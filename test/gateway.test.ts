/**
 * Edge-5xx handling: the readable rewrite and the transport retry.
 *
 * Two properties matter and both are asserted here rather than assumed:
 *  1. the rewrite must not change what pi thinks of the error — a `502` page is
 *     transient, so the composed string must still classify as retryable
 *     (pitfalls S33: pi classifies from the text, and the assertion runs on the
 *     raw and the rewritten string);
 *  2. the retry must re-send the SAME request body, stop at its budget, and
 *     leave everything that is not a 5xx alone.
 *
 * The recorded fixture is the exact `errorMessage` pi stored when CloudWAF
 * answered a chat request with an HTML page (2026-11-28, session 01a221a2-80cc-7).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  clarifyGatewayError,
  isGatewayError,
  rewriteErrorMessage,
  shouldRewrite,
} from "../errors.ts";
import { PROVIDER_ID } from "../models.ts";
import {
  DEFAULT_TRANSPORT_RETRY,
  RETRYABLE_STATUSES,
  TRANSPORT_RETRY_ENV_VAR,
  bufferRequestBody,
  resolveRetryDelayMs,
  retryingFetch,
  shouldRetryStatus,
  transportRetryEnabled,
  withTransportRetry,
  type TransportRetryConfig,
} from "../retry.ts";
import {
  BODY_81003_CN,
  ERROR_502_CLOUDWAF_RECORDED,
  flattenLikeSdk,
} from "./fixtures.ts";

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: PROVIDER_ID,
    model: "deepseek-v4.1-flash",
    usage: ZERO_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
}

const RETRYABLE_STATUS = /(?<![a-z0-9.])(?:500|502|503|504|520|524|525)(?![a-z0-9])/;

describe("edge 5xx rewrite", () => {
  test("the recorded CloudWAF 502 is clarified, keeps the original, stays retryable", () => {
    const raw = ERROR_502_CLOUDWAF_RECORDED;
    assert.equal(isRetryableAssistantError(assistant(raw)), true, "pi already retries the raw 502");

    const rewritten = rewriteErrorMessage(raw);
    assert.ok(rewritten, "the recorded page is rewrite-worthy");
    assert.match(rewritten!, /^modelarts:/, "provider sentinel");
    assert.match(rewritten!, /CloudWAF/);
    assert.match(rewritten!, /the API key is fine/);
    assert.ok(rewritten!.includes(raw), "original text preserved verbatim");
    assert.match(rewritten!, RETRYABLE_STATUS, "the status token survives into our own text");

    // Both of pi's classifiers must agree before and after.
    assert.equal(isRetryableAssistantError(assistant(rewritten!)), true);
    assert.equal(isContextOverflow(assistant(rewritten!)), false, "never a compaction trigger");
    assert.equal(isGatewayError(rewritten!), true, "turn_end can pick the gateway help entry");
    assert.equal(shouldRewrite({ role: "assistant", stopReason: "error", provider: PROVIDER_ID, errorMessage: rewritten! }), true);
  });

  test("idempotent: an already-rewritten message is not rewritten twice", () => {
    const once = rewriteErrorMessage(ERROR_502_CLOUDWAF_RECORDED)!;
    assert.equal(rewriteErrorMessage(once), null);
    assert.equal(clarifyGatewayError(once), undefined);
  });

  test("a 5xx status carrying a ModelArts code is the vendor's, not the edge's", () => {
    // The gateway can compose a 5xx prefix over a real vendor envelope; the code
    // is the better diagnosis, so the edge rewrite must stand down.
    const raw = flattenLikeSdk(502, BODY_81003_CN);
    assert.equal(clarifyGatewayError(raw), undefined);
    assert.equal(isGatewayError(raw), false);
    assert.match(rewriteErrorMessage(raw)!, /authentication failed/);
  });

  test("both markers are required: a status alone or HTML alone is not an edge 5xx", () => {
    assert.equal(clarifyGatewayError("502: upstream connect error"), undefined);
    assert.equal(clarifyGatewayError("429: <html><body>slow down</body></html>"), undefined);
    assert.equal(isGatewayError(ERROR_502_CLOUDWAF_RECORDED.slice(4)), false, "body without the status");
  });

  test("a rate limit is never laundered into an edge rewrite", () => {
    // 81101 throttles arrive as 429 and must stay exactly as pi sees them.
    const rateLimit = '429: {"error":{"code":"ModelArts.81101","message":"Too many requests"}}';
    assert.equal(clarifyGatewayError(rateLimit), undefined);
    assert.equal(isRetryableAssistantError(assistant(rewriteErrorMessage(rateLimit) ?? rateLimit)), true);
  });
});

describe("retry delay", () => {
  const config = { minDelayMs: 2_000, maxDelayMs: 20_000 };

  test("no header: the delay doubles per attempt and stops at the cap", () => {
    assert.equal(resolveRetryDelayMs({}, 1, config), 2_000);
    assert.equal(resolveRetryDelayMs({}, 2, config), 4_000);
    assert.equal(resolveRetryDelayMs({}, 3, config), 8_000);
    assert.equal(resolveRetryDelayMs({}, 40, config), 20_000);
  });

  test("retry-after is honored but floored at minDelayMs and capped", () => {
    assert.equal(resolveRetryDelayMs({ "retry-after": "5" }, 1, config), 5_000);
    assert.equal(resolveRetryDelayMs({ "retry-after": "0" }, 1, config), 2_000, "a 0 s hint just burns the budget");
    assert.equal(resolveRetryDelayMs({ "retry-after": "3600" }, 1, config), 20_000, "a long hint must not park the turn");
    assert.equal(resolveRetryDelayMs({ "retry-after-ms": "3000" }, 1, config), 3_000);
  });

  test("a Headers instance reads the same as a plain record", () => {
    const headers = new Headers({ "retry-after-ms": "4500" });
    assert.equal(resolveRetryDelayMs(headers, 1, config), 4_500);
  });

  test("an HTTP-date retry-after is measured against the given clock", () => {
    const now = Date.parse("2026-11-28T10:00:00Z");
    const headers = { "retry-after": new Date(now + 3_000).toUTCString() };
    assert.equal(resolveRetryDelayMs(headers, 1, config, now), 3_000);
  });
});

describe("retry decision", () => {
  test("only the configured statuses, only within the budget", () => {
    const config = { maxRetries: 2 };
    assert.equal(shouldRetryStatus(502, 1, config), true);
    assert.equal(shouldRetryStatus(503, 2, config), true);
    assert.equal(shouldRetryStatus(502, 3, config), false, "budget spent");
    assert.equal(shouldRetryStatus(429, 1, config), false, "429 belongs to pi's turn retry");
    assert.equal(shouldRetryStatus(404, 1, config), false);
    assert.ok(RETRYABLE_STATUSES.includes(502) && !RETRYABLE_STATUSES.includes(429));
  });
});

describe("replayable request bodies", () => {
  test("strings and bytes come back as themselves, an iterable is materialised once", async () => {
    assert.equal(await bufferRequestBody("{}"), "{}");
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal(await bufferRequestBody(bytes), bytes);

    async function* chunks() {
      yield '{"a":';
      yield new TextEncoder().encode("1}");
    }
    const buffered = (await bufferRequestBody(chunks())) as Uint8Array;
    assert.equal(new TextDecoder().decode(buffered), '{"a":1}');
  });

  test("a body we cannot buffer is returned as-is, so the request is sent once", async () => {
    const notIterable = { plain: "object" };
    assert.equal(await bufferRequestBody(notIterable), notIterable);
  });
});

describe("retryingFetch", () => {
  const config: TransportRetryConfig = { ...DEFAULT_TRANSPORT_RETRY, minDelayMs: 1, maxDelayMs: 2 };

  test("re-sends a 5xx with the identical body and reports each wait", async () => {
    const seenBodies: unknown[] = [];
    let calls = 0;
    const inner = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      seenBodies.push(init?.body);
      return calls < 3 ? new Response(ERROR_502_CLOUDWAF_RECORDED, { status: 502 }) : new Response("ok");
    }) as typeof fetch;
    const waits: { attempt: number; status: number; delayMs: number }[] = [];
    const fetchImpl = retryingFetch(inner, { ...config, onRetryScheduled: (info) => waits.push(info) });

    const response = await fetchImpl("https://api.modelarts-maas.com/openai/v1/chat/completions", {
      method: "POST",
      body: '{"model":"deepseek-v4.1-flash"}',
    });

    assert.equal(response.status, 200);
    assert.equal(calls, 3);
    assert.deepEqual(seenBodies, Array(3).fill('{"model":"deepseek-v4.1-flash"}'));
    assert.deepEqual(waits.map((w) => w.status), [502, 502]);
    assert.deepEqual(waits.map((w) => w.attempt), [1, 2]);
  });

  test("budget exhausted: the last 502 is returned to pi unchanged", async () => {
    let calls = 0;
    const inner = (async () => {
      calls++;
      return new Response("<html><center>CloudWAF</center></html>", { status: 502 });
    }) as typeof fetch;
    const response = await retryingFetch(inner, config)("https://example.test/", { method: "POST", body: "{}" });
    assert.equal(response.status, 502);
    assert.equal(calls, config.maxRetries + 1);
  });

  test("a non-retryable status is passed straight through", async () => {
    let calls = 0;
    const inner = (async () => {
      calls++;
      return new Response('{"error":"bad key"}', { status: 401 });
    }) as typeof fetch;
    const response = await retryingFetch(inner, config)("https://example.test/");
    assert.equal(response.status, 401);
    assert.equal(calls, 1);
  });
});

describe("withTransportRetry", () => {
  /** Minimal stand-in for pi-ai's ProviderStreams: records the injected fetch. */
  function fakeApi() {
    const injected: (typeof fetch | undefined)[] = [];
    const api = {
      stream: (_model: unknown, _context: unknown, options?: { fetch?: typeof fetch }) => {
        injected.push(options?.fetch);
        return { events: [], result: async () => ({}) } as any;
      },
      streamSimple: (_model: unknown, _context: unknown, options?: { fetch?: typeof fetch }) => {
        injected.push(options?.fetch);
        return { events: [], result: async () => ({}) } as any;
      },
      fetchDeferred: (_model: unknown, _handle: unknown, options?: { fetch?: typeof fetch }) => {
        injected.push(options?.fetch);
        return { events: [], result: async () => ({}) } as any;
      },
      cancelDeferred: async (_model: unknown, _handle: unknown, options?: { fetch?: typeof fetch }) => {
        injected.push(options?.fetch);
      },
    };
    return { api: api as any, injected };
  }

  test("the off switch returns the adapter untouched", () => {
    const { api } = fakeApi();
    const env = (name: string) => (name === TRANSPORT_RETRY_ENV_VAR ? "off" : undefined);
    assert.equal(withTransportRetry(api, DEFAULT_TRANSPORT_RETRY, env), api);
    assert.equal(transportRetryEnabled((name) => (name === TRANSPORT_RETRY_ENV_VAR ? "0" : undefined)), false);
    assert.equal(transportRetryEnabled(() => undefined), true, "on by default");
  });

  test("every surface — including the optional deferred ones — gets the retrying fetch", () => {
    const { api, injected } = fakeApi();
    const wrapped = withTransportRetry(api, { ...DEFAULT_TRANSPORT_RETRY, minDelayMs: 1, maxDelayMs: 2 }, () => undefined);
    wrapped.stream({} as any, {} as any, undefined);
    wrapped.streamSimple({} as any, {} as any, undefined);
    wrapped.fetchDeferred?.({} as any, {} as any, undefined);
    void wrapped.cancelDeferred?.({} as any, {} as any, undefined);
    assert.equal(injected.length, 4);
    for (const fetchImpl of injected) assert.equal(typeof fetchImpl, "function");
  });

  test("wrapping twice does not stack two retry layers on one request", async () => {
    const { api, injected } = fakeApi();
    const config = { ...DEFAULT_TRANSPORT_RETRY, minDelayMs: 1, maxDelayMs: 2 };
    const twice = withTransportRetry(withTransportRetry(api, config, () => undefined), config, () => undefined);

    let calls = 0;
    const endpoint = (async () => {
      calls++;
      return calls === 1 ? new Response("", { status: 502 }) : new Response("ok");
    }) as typeof fetch;
    twice.stream({} as any, {} as any, { fetch: endpoint } as any);

    const response = await injected[0]!("https://example.test/", { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    assert.equal(calls, 2, "one layer retried once, not two layers retrying twice");
  });
});
