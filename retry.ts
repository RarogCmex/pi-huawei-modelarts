/**
 * Transparent transport retry for the gateway's own 5xx pages.
 *
 * WHY THIS EXISTS (recorded 2026-11-28, session `01a221a2-80cc-7`): the edge in
 * front of MaaS — CloudWAF — intermittently answers a chat request with a bare
 * HTML page instead of a ModelArts envelope:
 *
 *   `502 <html><head><title>502 Bad Gateway</title></head><body><center>
 *    <h1>502 Bad Gateway</h1></center><hr><center>CloudWAF</center></body></html>`
 *
 * Nine turns of that session surfaced exactly this at 15–42 s per turn, on a
 * key that answered fine on adjacent turns and the same model, so the failure
 * is at the edge: the request never reached the model backend. There is no
 * vendor code to clarify (the error layer in `errors.ts` owns the ModelArts
 * envelope) and nothing the user can fix — the only useful behaviour is to
 * re-issue the request.
 *
 * WHERE IT RUNS. pi calls the registered provider's wire adapter with an
 * `options.fetch` and pi-ai hands it to the OpenAI SDK (measured, pi-ai 1.7.0:
 * `dist/api/openai-completions.js:136` → `createClient(…, options?.fetch, …)`,
 * `:501` → `new OpenAI({ fetch })`). Wrapping that fetch retries BEFORE a stream
 * exists, so nothing is ever duplicated on the wire and neither pi nor the model
 * sees the flap. pi's own retry layer still sits above (`isRetryableAssistantError`
 * matches a bare `502`) and re-runs the turn with 2/4/8 s backoff if our budget
 * runs out — the two layers answer different questions and both stay.
 *
 * WHY 5xx ONLY, NOT 429. pi's turn retry already covers 429 with a larger
 * backoff, and the error layer deliberately leaves MaaS's 81101/81111/81116
 * throttles as pi sees them (they must stay retryable — errors.ts). Retrying
 * them here would hide the throttle and add load to the limit just hit.
 *
 * BILLING NOTE. A 502 means the WAF could not reach the backend, so no
 * generation was billed and no bytes were streamed. If a backend did process a
 * request whose answer was lost, the replay is billed twice — accepted: the
 * alternative is a failed turn the user re-sends manually at the same cost, and
 * pi's own retry would re-send it too.
 *
 * Toggle: `HUAWEI_MODELARTS_TRANSPORT_RETRY=0|false|off|no` (default ON).
 * `HUAWEI_MODELARTS_TRANSPORT_RETRY_DEBUG=1` prints one stderr line per retry.
 */

import type { ProviderStreams } from "@earendil-works/pi-ai";
import type { EnvReader } from "./models.ts";

export const TRANSPORT_RETRY_ENV_VAR = "HUAWEI_MODELARTS_TRANSPORT_RETRY";
export const TRANSPORT_RETRY_DEBUG_ENV_VAR = "HUAWEI_MODELARTS_TRANSPORT_RETRY_DEBUG";

/**
 * Statuses worth re-issuing. A POST cannot be replayed blind on every status, so
 * the set is explicit rather than open-ended 5xx: 501/505 are permanent answers,
 * and 520/524/525 are the Cloudflare-family edge codes that pi's own catalog also
 * treats as transient (`pi-ai/dist/utils/retry.js`), kept here for parity in case
 * the edge in front of a region changes vendor.
 */
export const RETRYABLE_STATUSES: readonly number[] = [500, 502, 503, 504, 520, 524, 525];

export interface TransportRetryConfig {
  /** Retries on top of the first attempt. */
  maxRetries: number;
  /** Floor for the backoff and for a server-supplied `retry-after`. */
  minDelayMs: number;
  /** Ceiling for any single wait (a long `retry-after` must not park the turn). */
  maxDelayMs: number;
  statusCodes?: readonly number[];
  /** Called before each wait, so the TUI can say what is happening. */
  onRetryScheduled?: (info: { attempt: number; status: number; delayMs: number }) => void;
}

/**
 * Two retries, not three: pi's turn-level retry already gives four attempts at
 * this turn, so the transport layer only has to cover the short edge flaps seen
 * in the recording — a longer budget would keep one turn hanging past a minute
 * instead of failing fast and letting pi's own backoff (2/4/8 s, visible) take
 * over. Delays double from 2 s so a flap that outlives the first probe is not
 * probed again at the same instant.
 */
export const DEFAULT_TRANSPORT_RETRY: TransportRetryConfig = {
  maxRetries: 2,
  minDelayMs: 2_000,
  maxDelayMs: 20_000,
};

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/** Retry is ON unless explicitly disabled — it only ever fires on a response the turn would lose. */
export function transportRetryEnabled(env: EnvReader = processEnv): boolean {
  const raw = env(TRANSPORT_RETRY_ENV_VAR)?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

export function transportRetryDebug(env: EnvReader = processEnv): boolean {
  const raw = env(TRANSPORT_RETRY_DEBUG_ENV_VAR)?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** Header bag as either a `Headers` or a plain record (tests and proxies pass both). */
type HeaderSource = Headers | Record<string, string | undefined>;

function headerValue(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const record = headers as Record<string, string | undefined>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : record[key];
}

/**
 * Wait before the next attempt. A server-supplied `retry-after(-ms)` is trusted
 * but never below `minDelayMs` (a 0 s hint just burns the budget we have) and
 * never above `maxDelayMs`; without a header the delay doubles per attempt from
 * `minDelayMs`. Pure.
 */
export function resolveRetryDelayMs(
  headers: HeaderSource,
  attempt: number,
  config: { minDelayMs: number; maxDelayMs: number },
  now: number = Date.now(),
): number {
  let fromHeader: number | undefined;
  const ms = headerValue(headers, "retry-after-ms");
  if (ms !== undefined) {
    const value = Number.parseFloat(ms);
    if (Number.isFinite(value)) fromHeader = value;
  }
  if (fromHeader === undefined) {
    const raw = headerValue(headers, "retry-after");
    if (raw !== undefined) {
      const seconds = Number.parseFloat(raw);
      if (!Number.isNaN(seconds)) fromHeader = seconds * 1000;
      else {
        const date = Date.parse(raw);
        if (!Number.isNaN(date)) fromHeader = date - now;
      }
    }
  }
  const exponential = config.minDelayMs * 2 ** Math.max(0, attempt - 1);
  const base = Math.max(fromHeader ?? exponential, config.minDelayMs);
  return Math.min(base, config.maxDelayMs);
}

/** Whether this response is worth re-issuing, given the attempts already spent. */
export function shouldRetryStatus(
  status: number,
  attempt: number,
  config: Pick<TransportRetryConfig, "maxRetries" | "statusCodes">,
): boolean {
  if (attempt > config.maxRetries) return false;
  return (config.statusCodes ?? RETRYABLE_STATUSES).includes(status);
}

/**
 * Make a request body replayable. The OpenAI SDK sends a stringified JSON body,
 * but a `fetch`-level caller can hand over an async iterable (one-shot by
 * construction, and `undici` marks it used after the first pass), so bytes are
 * materialised once. Anything we cannot buffer comes back unchanged and the
 * request is then sent exactly once — a retry that could send a different body
 * would be worse than the 502.
 */
export async function bufferRequestBody(body: unknown): Promise<unknown> {
  if (body === undefined || body === null) return body;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) return body;
  const iterable = body as { [Symbol.asyncIterator]?: unknown };
  if (typeof iterable[Symbol.asyncIterator] !== "function") return body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    chunks.push(bytes);
    total += bytes.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Abortable wait: an aborted turn must not be parked in our backoff. */
function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Marks our wrapper so a nested wrap (streamSimple → stream) does not retry twice. */
const RETRY_FETCH = Symbol.for("modelarts.transportRetry");

/**
 * A fetch that re-issues 5xx responses with backoff. Everything else — including
 * a transport throw, which pi's retry layer already owns — passes straight
 * through untouched.
 */
export function retryingFetch(
  inner: typeof fetch,
  config: TransportRetryConfig = DEFAULT_TRANSPORT_RETRY,
): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // A Request carrying its own body is one-shot; keep a pristine clone for
    // replays and send the original first.
    const requestWithBody =
      typeof Request !== "undefined" && input instanceof Request && input.body !== null;
    const pristine = requestWithBody && init?.body === undefined ? (input as Request).clone() : undefined;

    let body: unknown;
    let replayable = true;
    try {
      body = await bufferRequestBody(init?.body);
    } catch {
      replayable = false;
      body = init?.body;
    }
    const signal = init?.signal ?? undefined;

    for (let attempt = 1; ; attempt++) {
      const attemptInit: RequestInit | undefined =
        init === undefined ? undefined : { ...init, body: body as BodyInit | null | undefined };
      const attemptInput: RequestInfo | URL =
        pristine !== undefined && attempt > 1 ? pristine.clone() : input;
      const response = await inner(attemptInput, attemptInit);

      if (!replayable || !shouldRetryStatus(response.status, attempt, config)) return response;

      // Release the error body before re-issuing: an unread body keeps the
      // socket checked out of the pool for as long as it takes to be collected.
      await response.body?.cancel().catch(() => {});
      const delayMs = resolveRetryDelayMs(response.headers, attempt, config);
      config.onRetryScheduled?.({ attempt, status: response.status, delayMs });
      await sleep(delayMs, signal);
      // Aborted during the wait: fail the way an interrupted fetch fails, so
      // pi-ai marks the turn `aborted` instead of `error` (a re-send here would
      // be a request nobody is waiting for).
      if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    }
  };
  Object.defineProperty(wrapped, RETRY_FETCH, { value: true });
  return wrapped as typeof fetch;
}

/**
 * Wrap a provider's wire surface so its requests go through `retryingFetch`.
 *
 * A proxy, not a rebuild: `stream`/`streamSimple` forward to the adapter
 * unchanged, and the optional deferred members are forwarded too — dropping them
 * would silently disable pi's deferred fetching for this provider the moment the
 * host starts using it (the same trap pi-longcat documents).
 */
export function withTransportRetry(
  api: ProviderStreams,
  config: TransportRetryConfig = DEFAULT_TRANSPORT_RETRY,
  env: EnvReader = processEnv,
): ProviderStreams {
  if (!transportRetryEnabled(env)) return api;

  const inject = <T extends { fetch?: typeof fetch } | undefined>(options: T): T => {
    const inner = options?.fetch;
    if ((inner as { [RETRY_FETCH]?: boolean } | undefined)?.[RETRY_FETCH]) return options as T;
    return { ...(options ?? ({} as T)), fetch: retryingFetch(inner ?? globalThis.fetch, config) } as T;
  };

  const wrapped: ProviderStreams = {
    stream: (model, context, options) => api.stream(model, context, inject(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, inject(options)),
  };
  if (api.fetchDeferred) {
    wrapped.fetchDeferred = (model, handle, options) =>
      api.fetchDeferred!(model, handle, inject(options));
  }
  if (api.cancelDeferred) {
    wrapped.cancelDeferred = (model, handle, options) =>
      api.cancelDeferred!(model, handle, inject(options));
  }
  return wrapped;
}
