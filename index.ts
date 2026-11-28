/**
 * Huawei ModelArts MaaS provider for pi.
 *
 * Registers `modelarts` as a first-class pi-ai provider over ONE region per
 * process: CN Guiyang (https://api.modelarts-maas.com) or HK
 * (https://api-ap-southeast-1.modelarts-maas.com), selected with
 * HUAWEI_MODELARTS_REGION=cn|hk (default cn) or wholesale with
 * HUAWEI_MODELARTS_BASE_URL. Keys are region-scoped — a HK key is 401 on the
 * CN host and vice versa (measured 2026-11-26) — so one key per region. Auth is
 * `Authorization: Bearer <key>` via HUAWEI_MODELARTS_API_KEY or `/login`.
 *
 * Wired here:
 *   - message_end: ModelArts-envelope error rewrites (overflow → compaction
 *     marker, 81002/81003 auth, 81004 no-access, 81009 invalid model, and the
 *     edge's own CloudWAF 5xx HTML page), all guarded to this provider's
 *     messages and all keeping the original text.
 *   - turn_end: persistent help entry in the TUI only (the ctx.hasUI gate is
 *     load-bearing — an entry after an errored assistant message makes `pi -p`
 *     print nothing). Two entries: the credential/model one and a separate
 *     edge-5xx one, because "check your region-scoped key" is the wrong advice
 *     for a CloudWAF 502 (the key is fine — errors.ts:isGatewayError).
 *   - before_provider_request: adds `chat_template_kwargs.thinking:false` when
 *     pi sends `reasoning_effort:"none"` (the off level) — the measured off
 *     switch on the OpenAI surface. Never fires for openpangu (pi's
 *     chat-template format emits the toggle itself) or glm-5.3 (forced
 *     thinker, no reasoning_effort is ever sent).
 *   - session_start: warns when HUAWEI_MODELARTS_REGION/SURFACE hold an
 *     unrecognized value (there is no notify at registration — pitfalls P52),
 *     and hands the transport-retry layer a notifier so a re-issued 5xx says so
 *     in the TUI instead of looking like a hang (retry.ts).
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees. This is
// the only pi-runtime-only import in the package; everything else lives in
// modules plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  REGION_ENV_VAR,
  SURFACE_ENV_VAR,
  PROVIDER_ID,
  resolveRegion,
  resolveSurface,
} from "./models.ts";
import { rewriteErrorMessage, shouldRewrite, syncThinkingToggle, isGatewayError } from "./errors.ts";
import { withTransportRetry, DEFAULT_TRANSPORT_RETRY, transportRetryDebug } from "./retry.ts";
import { buildModelArtsProvider } from "./provider.ts";

export default function (pi: ExtensionAPI) {
  // The transport-retry layer lives below pi's events (it wraps the provider's
  // fetch), so the only way it can speak is through a notifier handed over at
  // session start. Without it a 502 flap looks like a hang: pi itself prints
  // nothing while a request is being re-issued.
  let notify: ((message: string, type?: "info" | "warning" | "error") => void) | undefined;
  const lastRetryNotify = new Map<number, number>();
  const retryConfig = {
    ...DEFAULT_TRANSPORT_RETRY,
    onRetryScheduled: (info: { attempt: number; status: number; delayMs: number }) => {
      const seconds = Math.max(1, Math.round(info.delayMs / 1000));
      if (transportRetryDebug()) {
        console.error(
          `[${PROVIDER_ID}] edge ${info.status}: re-issuing (attempt ${info.attempt} of ` +
            `${DEFAULT_TRANSPORT_RETRY.maxRetries}, in ${seconds}s)`,
        );
      }
      // One toast per status per 10 s: a flapping edge must not turn the whole
      // screen into repeated notices, and the numbers are in the message.
      const now = Date.now();
      const last = lastRetryNotify.get(info.status);
      if (last !== undefined && now - last < 10_000) return;
      lastRetryNotify.set(info.status, now);
      notify?.(
        `${PROVIDER_ID}: the edge answered ${info.status} (CloudWAF) — re-issuing the request ` +
          `(attempt ${info.attempt} of ${DEFAULT_TRANSPORT_RETRY.maxRetries}, in ${seconds}s). ` +
          `The key is fine; nothing to rotate.`,
        "info",
      );
    },
  };

  pi.on("message_end", (event) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") return;
    // Guard on the MESSAGE's own provider, not ctx.model — the context model
    // can be stale or belong to another provider.
    if (message.provider !== PROVIDER_ID) return;
    const rewritten = rewriteErrorMessage(message.errorMessage ?? "");
    if (!rewritten) return;
    return { message: { ...message, errorMessage: rewritten } };
  });

  // Persistent help in the TUI only; deduped via customType so re-emits do not
  // stack. Print mode keeps only the rewritten error bubble (pi -p reads the
  // last message and requires role === "assistant").
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const msg = event.message as unknown as {
      role: string;
      stopReason?: string;
      provider?: string;
      errorMessage?: string;
    };
    if (!shouldRewrite(msg)) return;
    // A CloudWAF 5xx has no credential cause: the generic "keys are
    // region-scoped" entry would send the user to rotate a working key, so it
    // gets its own entry and its own dedupe slot.
    const gateway = isGatewayError(msg.errorMessage);
    const customType = gateway ? "modelarts-gateway-help" : "modelarts-error-help";
    if (event.entries.some((e) => (e as { customType?: string }).customType === customType)) return;
    const content = gateway
      ? `ModelArts MaaS: the edge in front of the gateway (CloudWAF) answered a 5xx HTML ` +
        `page — the request never reached the model, so this is not your key and not your ` +
        `balance. It is transient: the plugin re-issues each request twice before pi's own ` +
        `retry takes over. If it lasts more than a couple of minutes, switch region ` +
        `(\`${REGION_ENV_VAR}=cn|hk\`) or model and send again.`
      : `ModelArts MaaS: see the error above. Keys are region-scoped — check ` +
        `\`${REGION_ENV_VAR}=cn|hk\` matches the key's region, then \`/login ${PROVIDER_ID}\` ` +
        `or set HUAWEI_MODELARTS_API_KEY. Key management: ` +
        `https://support.huaweicloud.com/intl/en-us/api-maas/CreateApiKeV2.html`;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType,
          content,
          display: true,
        },
      ],
    };
  });

  // The thinking-toggle sync (see errors.ts). Guarded twice: the context
  // provider when pi supplies it, and the payload's own model id otherwise
  // (background requests can have ctx.model undefined).
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx?.model?.provider !== undefined && ctx.model.provider !== PROVIDER_ID) return undefined;
    const payload = event.payload as Record<string, any> | undefined;
    if (!payload || typeof payload !== "object") return undefined;
    if (typeof payload.model !== "string" || !payload.model) return undefined;
    return syncThinkingToggle(payload) ?? undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    notify = (message, type) => ctx.ui.notify(message, type);
    const region = resolveRegion();
    if (!region.recognized) {
      ctx.ui.notify(
        `⚠ ${REGION_ENV_VAR}=${JSON.stringify(region.requested)} is not "cn"|"hk" — ` +
          `falling back to region "cn" (${PROVIDER_ID}).`,
        "info",
      );
    }
    const surface = resolveSurface();
    if (!surface.recognized) {
      ctx.ui.notify(
        `⚠ ${SURFACE_ENV_VAR}=${JSON.stringify(surface.requested)} is not "openai"|"v1"|"v2" — ` +
          `falling back to the /openai/v1 surface (${PROVIDER_ID}).`,
        "info",
      );
    }
  });

  // The wire surface is wrapped, not replaced: retry.ts re-issues a 5xx at the
  // fetch level, before a stream exists (see its header for the recording).
  pi.registerProvider(
    buildModelArtsProvider(withTransportRetry(openAICompletionsApi(), retryConfig)),
  );
}
