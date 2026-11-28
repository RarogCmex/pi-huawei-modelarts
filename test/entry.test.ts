/**
 * Fake-pi entry test: import the real extension default export with a stubbed
 * `ExtensionAPI` and assert the wiring (provider + hooks), then drive the hooks
 * with the shapes pi passes them — message_end replacement in place, turn_end
 * gated on ctx.hasUI, before_provider_request payload sync, session_start env
 * warnings. The no-network preload aliases "@earendil-works/pi-ai" to the
 * compat entrypoint so index.ts imports.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { PROVIDER_ID, REGION_ENV_VAR, SURFACE_ENV_VAR } from "../models.ts";
import { flattenLikeSdk, BODY_81003_HK, BODY_81004, ERROR_502_CLOUDWAF_RECORDED } from "./fixtures.ts";

type Handler = (event: any, context?: any) => any;

function fakePi(): {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  providers: any[];
  notifications: { message: string; type?: string }[];
} {
  const handlers = new Map<string, Handler[]>();
  const providers: any[] = [];
  const notifications: { message: string; type?: string }[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: (provider: any) => {
      providers.push(provider);
    },
    registerCommand: () => {},
  } as unknown as ExtensionAPI;
  return { pi, handlers, providers, notifications };
}

function run(handlers: Map<string, Handler[]>, event: string, payload: any, context?: any): any {
  let result: any;
  for (const handler of handlers.get(event) ?? []) result = handler(payload, context) ?? result;
  return result;
}

/** pi's `_replaceMessageInPlace`: mutate the stored object, keep its identity. */
function replaceInPlace(target: Record<string, unknown>, replacement: Record<string, unknown>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, replacement);
}

/** message_end → in-place replacement → turn_end, exactly as pi sequences them. */
function runTurn(
  handlers: Map<string, Handler[]>,
  rawErrorMessage: string,
  { hasUI = true, entries = [] as unknown[], provider = PROVIDER_ID } = {},
) {
  const message: Record<string, unknown> = {
    role: "assistant",
    stopReason: "error",
    provider,
    errorMessage: rawErrorMessage,
  };
  const endResult = run(handlers, "message_end", { message });
  if (endResult?.message) replaceInPlace(message, endResult.message as Record<string, unknown>);
  const turnResult = run(handlers, "turn_end", { outcome: "error", message, entries }, { hasUI });
  return { message, turnResult };
}

describe("extension wiring", () => {
  test("registers the modelarts provider and the four hooks", () => {
    const { pi, handlers, providers } = fakePi();
    extension(pi);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, PROVIDER_ID);
    assert.equal(providers[0].name, "Huawei ModelArts MaaS");
    assert.ok(providers[0].auth.apiKey);
    assert.deepEqual([...handlers.keys()].sort(), [
      "before_provider_request",
      "message_end",
      "session_start",
      "turn_end",
    ]);
  });

  test("message_end rewrites a recorded 81003 auth failure and keeps the original", () => {
    const { pi, handlers } = fakePi();
    extension(pi);
    const raw = flattenLikeSdk(401, BODY_81003_HK);
    const result = run(handlers, "message_end", {
      message: { role: "assistant", stopReason: "error", provider: PROVIDER_ID, errorMessage: raw },
    });
    assert.match(result.message.errorMessage, /authentication failed/);
    assert.ok(result.message.errorMessage.includes(raw), "original text preserved");
  });

  test("message_end ignores other providers and non-error messages", () => {
    const { pi, handlers } = fakePi();
    extension(pi);
    const raw = flattenLikeSdk(401, BODY_81003_HK);
    assert.equal(
      run(handlers, "message_end", {
        message: { role: "assistant", stopReason: "error", provider: "openai", errorMessage: raw },
      }),
      undefined,
    );
    assert.equal(
      run(handlers, "message_end", {
        message: { role: "assistant", stopReason: "stop", provider: PROVIDER_ID, errorMessage: raw },
      }),
      undefined,
    );
  });

  test("message_end clarifies 81004 as entitlement, not credentials", () => {
    const { pi, handlers } = fakePi();
    extension(pi);
    const raw = flattenLikeSdk(403, BODY_81004);
    const result = run(handlers, "message_end", {
      message: { role: "assistant", stopReason: "error", provider: PROVIDER_ID, errorMessage: raw },
    });
    assert.match(result.message.errorMessage, /no access to that model/);
  });

  test("turn_end appends the help entry in the TUI, deduped, and NOT in print mode", () => {
    const { pi, handlers } = fakePi();
    extension(pi);
    const raw = flattenLikeSdk(401, BODY_81003_HK);

    const tui = runTurn(handlers, raw, { hasUI: true });
    const entries1 = (tui.turnResult?.entries ?? []) as { customType?: string }[];
    assert.equal(entries1.length, 1);
    assert.equal(entries1[0].customType, "modelarts-error-help");

    // a re-emit of the same turn adds no second entry (dedupe on customType:
    // the handler returns undefined, leaving the passed entries untouched)
    const again = runTurn(handlers, raw, { hasUI: true, entries: tui.turnResult.entries });
    assert.equal(again.turnResult, undefined);

    // print mode (hasUI false): no entry, so `pi -p` still prints the error
    const print = runTurn(handlers, raw, { hasUI: false });
    assert.equal(print.turnResult, undefined);

    // a successful turn gets nothing
    const ok = run(handlers, "turn_end", { outcome: "success", message: {}, entries: [] }, { hasUI: true });
    assert.equal(ok, undefined);
  });

  test("turn_end gives the recorded CloudWAF 502 its own help entry, not the key advice", () => {
    const { pi, handlers } = fakePi();
    extension(pi);

    const tui = runTurn(handlers, ERROR_502_CLOUDWAF_RECORDED, { hasUI: true });
    assert.match(tui.message.errorMessage as string, /CloudWAF/);
    const entries = (tui.turnResult?.entries ?? []) as { customType?: string; content?: string }[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0].customType, "modelarts-gateway-help");
    assert.match(String(entries[0].content), /not your key/, "no key rotation advice on an edge 5xx");

    // dedupe is keyed on the gateway customType, so a credential entry (or a
    // re-emit) cannot swallow it
    const again = runTurn(handlers, ERROR_502_CLOUDWAF_RECORDED, {
      hasUI: true,
      entries: tui.turnResult.entries,
    });
    assert.equal(again.turnResult, undefined);

    // print mode stays silent, exactly like the credential path
    assert.equal(runTurn(handlers, ERROR_502_CLOUDWAF_RECORDED, { hasUI: false }).turnResult, undefined);

    // and the credential entry is still what an auth failure gets
    const auth = runTurn(handlers, flattenLikeSdk(401, BODY_81003_HK), { hasUI: true });
    const authEntries = (auth.turnResult?.entries ?? []) as { customType?: string }[];
    assert.equal(authEntries[0].customType, "modelarts-error-help");
  });

  test("before_provider_request syncs the toggle only for our provider and only for off", () => {
    const { pi, handlers } = fakePi();
    extension(pi);
    const hook = (payload: any, ctx?: any) =>
      run(handlers, "before_provider_request", { payload }, ctx ?? { model: { provider: PROVIDER_ID } });

    const off = hook({ model: "glm-5.2", reasoning_effort: "none" });
    assert.deepEqual(off.chat_template_kwargs, { thinking: false });

    assert.equal(hook({ model: "glm-5.2", reasoning_effort: "high" }), undefined, "levels untouched");
    assert.equal(hook({ model: "glm-5.3" }), undefined, "forced thinker untouched");
    assert.equal(
      hook({ model: "openpangu-2.0-flash", chat_template_kwargs: { thinking: true } }),
      undefined,
      "chat-template payload already carries the toggle",
    );
    // a different provider in ctx is left alone even if the payload looks ours
    assert.equal(
      hook({ model: "glm-5.2", reasoning_effort: "none" }, { model: { provider: "openai" } }),
      undefined,
    );
    // no ctx model at all (background request): the payload model id decides
    const bg = hook({ model: "deepseek-v4.1-flash", reasoning_effort: "none" }, { model: undefined });
    assert.deepEqual(bg.chat_template_kwargs, { thinking: false });
  });

  test("session_start warns on an unrecognized REGION/SURFACE value, only with UI", () => {
    const { pi, handlers, notifications } = fakePi();
    const savedRegion = process.env[REGION_ENV_VAR];
    const savedSurface = process.env[SURFACE_ENV_VAR];
    process.env[REGION_ENV_VAR] = "eu";
    process.env[SURFACE_ENV_VAR] = "responses";
    try {
      extension(pi);
      const ctx = {
        hasUI: true,
        ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
      };
      run(handlers, "session_start", {}, ctx);
      assert.equal(notifications.length, 2);
      assert.match(notifications[0].message, new RegExp(`${REGION_ENV_VAR}=.*falling back to region "cn"`));
      assert.match(notifications[1].message, new RegExp(`${SURFACE_ENV_VAR}=.*falling back`));

      notifications.length = 0;
      run(handlers, "session_start", {}, { hasUI: false, ui: ctx.ui });
      assert.equal(notifications.length, 0, "no notify in print mode");
    } finally {
      if (savedRegion === undefined) delete process.env[REGION_ENV_VAR];
      else process.env[REGION_ENV_VAR] = savedRegion;
      if (savedSurface === undefined) delete process.env[SURFACE_ENV_VAR];
      else process.env[SURFACE_ENV_VAR] = savedSurface;
    }
  });

  test("session_start is quiet when the env values are recognized", () => {
    const { pi, handlers, notifications } = fakePi();
    const savedRegion = process.env[REGION_ENV_VAR];
    process.env[REGION_ENV_VAR] = "hk";
    try {
      extension(pi);
      const ctx = {
        hasUI: true,
        ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
      };
      run(handlers, "session_start", {}, ctx);
      assert.equal(notifications.length, 0);
      // and the provider was still built for hk
    } finally {
      if (savedRegion === undefined) delete process.env[REGION_ENV_VAR];
      else process.env[REGION_ENV_VAR] = savedRegion;
    }
  });
});
