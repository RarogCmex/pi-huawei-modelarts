/**
 * Error-message clarification and the thinking-toggle payload sync for the
 * ModelArts MaaS gateway.
 *
 * MaaS answers errors in two envelopes (both recorded byte-for-byte in
 * research/providers/huawei-modelarts/raw/probe-log.jsonl and build-ledger.json,
 * 2026-11-26/27 — the test fixtures copy them verbatim):
 *
 *   chat surfaces:  {"error":{"code":"ModelArts.81xxx","message":…,"param":…,"type":…},
 *                    "error_code":"ModelArts.81xxx","error_msg":…,"span_id":…}
 *   route miss:     {"error_msg":"The API does not exist …","error_code":"APIG.0101",
 *                    "request_id":"…"}
 *
 * The nested `error.code`/`error.message` survives pi-ai's SDK flattening, so
 * pi's composed message already carries the status and the vendor code
 * (`401: {"code":"ModelArts.81003",…}`) and pi's own retry catalog classifies
 * 4xx/429 correctly. What the rewrites below add is *readability and action*:
 * they name the real cause (bad key vs wrong-region key vs no model access),
 * the key-doc URL, `/login modelarts` and the env var — while KEEPING the
 * original text appended, because pi classifies from the composed string and a
 * rewrite that drops the status/code token changes retryability (pitfalls S33;
 * the tests assert both directions against pi's real classifiers).
 *
 * Rewrites, in the order the entry point applies them:
 *   1. normalizeOverflowError — prefix `context_length_exceeded:` so pi's
 *      auto-compaction fires. NOTE: no overflow body was ever recorded for MaaS
 *      (the oversized-prompt probe was deliberately not run — an accepted
 *      overshoot is billed in full), so the patterns are pi's generic ones
 *      plus CJK length phrasings; the README marks this UNVERIFIED.
 *   2. clarifyAuthError — 81002/81003 (+ 401/400 auth wording): the key is
 *      invalid/revoked OR belongs to the other region (keys are region-scoped,
 *      measured: a HK key is byte-identical 401 on the CN host).
 *   3. clarifyNoAccessError — 81004: the key works but has no access to this
 *      model (measured for openpangu-2.1-pro/2.0-pro and glm.5.2-arkts-spark with
 *      the CN key) — an entitlement/whitelist problem, not a credential one.
 *   4. clarifyInvalidModelError — 81009: the id is not callable on this
 *      region/surface (listing ≠ callable, measured: kimi-k3.1-pro,
 *      glm-5.3-flash, and the docs spelling glm-5.2-arkts-spark).
 *   5. clarifyGatewayError — the edge's own 5xx HTML page (CloudWAF 502,
 *      measured 2026-11-28). No vendor code exists in it, so this rewrite only
 *      says who failed, that the key is fine, and that the request gets
 *      re-issued (transport retry in retry.ts, then pi's turn retry).
 *
 * Rate limits (81101/81111/81116, HTTP 429) are deliberately NOT rewritten:
 * pi's retry catalog already matches the `429:` prefix and the vendor code, so
 * they stay retryable — asserted in the tests.
 */

import { API_KEY_ENV_VAR, API_KEYS_DOC_URL, PROVIDER_ID, REGION_ENV_VAR } from "./models.ts";

/** pi's compaction marker (docs/custom-provider.md) — matches pi's generic overflow pattern. */
const OVERFLOW_MARKER = "context_length_exceeded";

/**
 * Overflow phrasings. pi's own patterns are English/OpenAI-oriented; the CJK
 * alternatives cover the vendor's documented error style. UNVERIFIED against a
 * recorded MaaS body (none exists) — the live harness re-checks on the first
 * real overflow.
 */
const OVERFLOW_RE =
  /context[_ ]length[_ ]exceeded|exceeds the (model )?context window|max[_ ](prompt|seq|total)[_ ]tokens|prompt.{0,20}too long|tokens? too long|超过.{0,12}长度|超出.{0,12}长度|超出.{0,12}token|上下文.{0,12}超/i;

/** Never let a throttle become a compaction trigger — veto FIRST. */
const RATE_LIMIT_RE =
  /rate.?limit|too many requests|\b429\b|\bRPM\b|\bTPM\b|\bRPD\b|\bTPD\b|\bquota\b|81101|81111|81116/i;

/** 81002 (no Bearer) / 81003 (bad or wrong-region key). */
const AUTH_RE = /ModelArts\.810(02|03)\b|authorization header is empty|invalid authorization header|failed to parse the authentication/i;

/** 81004 — key valid, model not entitled to it. */
const NO_ACCESS_RE = /ModelArts\.81004\b|do not have access/i;

/** 81009 — id not callable here. */
const INVALID_MODEL_RE = /ModelArts\.81009\b|invalid model|model specified by the model parameter/i;

/**
 * Gateway 5xx from the edge, as recorded 2026-11-28 (session 01a221a2-80cc-7,
 * nine turns, byte-identical): `502 <html>…<hr><center>CloudWAF</center>…`. The
 * edge in front of MaaS answers with an HTML page, not a ModelArts envelope, so
 * no vendor code exists to clarify — only the fact that it is the edge's own
 * failure, that the key is fine, and that the request has to be re-issued.
 *
 * Two-part trigger on purpose. The status has to sit where the SDK puts it — at
 * the start of the composed message (`502 <body>`), not merely somewhere in the
 * text: the recorded page itself contains `502 Bad Gateway` inside its `<h1>`,
 * so a body-only message would otherwise be read as a status-bearing one. The
 * HTML/gateway marker is required as well, so a vendor body that happens to
 * mention a 5xx is never mistaken for the edge's page.
 */
const EDGE_STATUS_AT_START_RE = /^(\d{3})(?![a-z0-9])/i;
/** Our own rewrite names the status again (`… HTTP 502 …`), so an already-rewritten message classifies too. */
const EDGE_STATUS_IN_REWRITE_RE = /^modelarts:[\s\S]*?\bHTTP (\d{3})\b/;
const EDGE_STATUSES = new Set([500, 502, 503, 504, 520, 524, 525]);
const GATEWAY_HTML_RE = /<\s*(?:!doctype|html|head|body|title|center|h1)\b|CloudWAF|Bad Gateway|Gateway Time-?out|Service Unavailable/i;

/** A ModelArts/APIG code means MaaS answered — the vendor rewrites own that message. */
const VENDOR_CODE_RE = /ModelArts\.\d{5}|APIG\.\d{4}/;

/** The edge's 5xx status, when the message really carries one in status position. */
function edgeStatus(message: string): number | undefined {
  const atStart = EDGE_STATUS_AT_START_RE.exec(message)?.[1];
  const inRewrite = EDGE_STATUS_IN_REWRITE_RE.exec(message)?.[1];
  const raw = atStart ?? inRewrite;
  if (raw === undefined) return undefined;
  const status = Number.parseInt(raw, 10);
  return EDGE_STATUSES.has(status) ? status : undefined;
}

/** Idempotence sentinel for every rewrite below. */
const SENTINEL = `${PROVIDER_ID}:`;

function alreadyRewritten(message: string): boolean {
  return message.startsWith(SENTINEL) || message.startsWith(OVERFLOW_MARKER);
}

/**
 * Map overflow phrasing onto pi's `context_length_exceeded` marker so
 * auto-compaction runs. Rate limits are vetoed first (a busy gateway must never
 * trigger a destructive compaction loop). Idempotent.
 */
export function normalizeOverflowError(errorMessage: string): string | null {
  if (!errorMessage) return null;
  if (alreadyRewritten(errorMessage)) return null;
  if (RATE_LIMIT_RE.test(errorMessage)) return null;
  if (!OVERFLOW_RE.test(errorMessage)) return null;
  return `${OVERFLOW_MARKER}: ${errorMessage}`;
}

/**
 * Auth failure (bad/revoked key, or a key of the OTHER region — measured:
 * keys are region-scoped and the 81003 dialect differs per host). Returns the
 * rewritten text, or undefined to leave pi's message untouched.
 */
export function clarifyAuthError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (alreadyRewritten(trimmed)) return undefined;
  if (!AUTH_RE.test(trimmed)) return undefined;
  return (
    `${SENTINEL} authentication failed — the API key is invalid, revoked, or belongs to the ` +
    `OTHER region (MaaS keys are region-scoped and do not cross hosts; the region is chosen ` +
    `with ${REGION_ENV_VAR}=cn|hk). Create or verify the key per ${API_KEYS_DOC_URL}, then run ` +
    `\`/login ${PROVIDER_ID}\` or set ${API_KEY_ENV_VAR}. Original: ${errorMessage}`
  );
}

/**
 * 81004 — the credential was accepted but this key has no access to the model
 * (per-key model whitelist / entitlement). Says plainly that rotating to
 * another key of the same account may not help; the console owns the grant.
 */
export function clarifyNoAccessError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (alreadyRewritten(trimmed)) return undefined;
  if (!NO_ACCESS_RE.test(trimmed)) return undefined;
  return (
    `${SENTINEL} the API key was accepted, but this account/key has no access to that model ` +
    `(HTTP 403 ModelArts.81004 — a per-key model whitelist/entitlement, not a credential ` +
    `problem; measured 2026-11-27 for openpangu-2.1-pro / openpangu-2.0-pro / ` +
    `glm.5.2-arkts-spark with the CN key). Check the key's model scope in the Huawei Cloud ` +
    `console (${API_KEYS_DOC_URL}). Original: ${errorMessage}`
  );
}

/**
 * 81009 — the model id is not callable on this region/surface even when the
 * listing shows it (measured: listing ≠ callable). Non-retryable; points at
 * the listing as the source of callable ids.
 */
export function clarifyInvalidModelError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (alreadyRewritten(trimmed)) return undefined;
  if (!INVALID_MODEL_RE.test(trimmed)) return undefined;
  return (
    `${SENTINEL} the model id is not callable on this region/surface (ModelArts.81009). ` +
    `The /v2/models listing is not the callable set — some listed ids are rejected here ` +
    `(measured 2026-11-26/27). Original: ${errorMessage}`
  );
}

/**
 * Edge 5xx (CloudWAF's HTML page). Says what it is and what not to do: the key
 * is not the problem, so `/login` and rotation are wasted effort; the status
 * token is kept in our own sentence as well as in the appended original, because
 * pi classifies retryability from the composed string and dropping `502` would
 * silently turn a transient edge flap into a permanent error (S33).
 *
 * Rate limits are vetoed and a vendor code disables the rewrite: a 429 is never
 * an edge 5xx, and a ModelArts envelope has a real cause the other rewrites name
 * better.
 */
export function clarifyGatewayError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (alreadyRewritten(trimmed)) return undefined;
  if (RATE_LIMIT_RE.test(trimmed)) return undefined;
  if (VENDOR_CODE_RE.test(trimmed)) return undefined;
  const status = edgeStatus(trimmed);
  if (status === undefined || !GATEWAY_HTML_RE.test(trimmed)) return undefined;
  return (
    `${SENTINEL} the MaaS edge answered HTTP ${status} with an HTML page (CloudWAF, the gateway in ` +
    `front of MaaS — measured 2026-11-28, nine turns of one session, byte-identical): the request ` +
    `never reached the model backend, so the API key is fine and nothing needs rotating. This is ` +
    `transient — pi retries a 5xx turn on its own and the plugin re-issues each request at the ` +
    `transport first; if it persists for more than a couple of minutes, switch region ` +
    `(${REGION_ENV_VAR}=cn|hk) or model. Original: ${errorMessage}`
  );
}

/**
 * True for an error this layer classifies as an edge 5xx — on the raw message and
 * on our own rewritten one, so `turn_end` (which reads the already-replaced
 * message) can pick the right help entry.
 */
export function isGatewayError(errorMessage: string | undefined): boolean {
  if (typeof errorMessage !== "string") return false;
  const trimmed = errorMessage.trim();
  if (RATE_LIMIT_RE.test(trimmed) || VENDOR_CODE_RE.test(trimmed)) return false;
  return edgeStatus(trimmed) !== undefined && GATEWAY_HTML_RE.test(trimmed);
}

/** Ordered rewrite chain; first match wins. Pure. */
export function rewriteErrorMessage(errorMessage: string): string | null {
  const overflow = normalizeOverflowError(errorMessage);
  if (overflow) return overflow;
  return (
    clarifyAuthError(errorMessage) ??
    clarifyNoAccessError(errorMessage) ??
    clarifyInvalidModelError(errorMessage) ??
    clarifyGatewayError(errorMessage) ??
    null
  );
}

/**
 * True when an assistant message carries a rewrite-worthy MaaS error. Must
 * ALSO match our own rewritten text (the `modelarts:` sentinel): pi replaces
 * the finalized message in place, so the turn_end handler reads the already-
 * rewritten errorMessage and an idempotence-only guard would swallow the help
 * entry (pitfalls P51).
 */
export function shouldRewrite(message: {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason === "error" &&
    message.provider === PROVIDER_ID &&
    typeof message.errorMessage === "string" &&
    (message.errorMessage.startsWith(SENTINEL) ||
      rewriteErrorMessage(message.errorMessage) !== null)
  );
}

// --- payload sync: chat_template_kwargs.thinking ----------------------------

/**
 * MaaS's OpenAI surface controls thinking with TWO fields (vendor docs
 * model-call-021): `chat_template_kwargs: {thinking: bool}` and
 * `reasoning_effort`. pi's default "openai" thinkingFormat emits only the
 * top-level `reasoning_effort`; the toggle object has to be added per request.
 *
 * Measured 2026-11-26/27 (bounded, build-ledger.json): `chat_template_kwargs.
 * thinking:false` alone yields reasoning_tokens=0 on glm-5.2, deepseek-v4.1-
 * flash and openpangu-2.0-flash; `reasoning_effort:"none"` alone does so on the
 * glm/deepseek backends. So the sync only needs to fire for the OFF case: when
 * pi sends `reasoning_effort:"none"` (the off level mapped per catalog), the
 * toggle is added as false. Level requests keep the vendor default (thinking
 * ON), so nothing is added for them.
 *
 * The hook must NOT touch: openpangu payloads (pi's "chat-template" format
 * already emits chat_template_kwargs itself, and openpangu ignores
 * reasoning_effort entirely — measured), and forced-thinker payloads (glm-5.3:
 * no reasoning_effort is ever sent — all-null map — and `disabled` is a 400).
 * Pure and idempotent.
 */
export function syncThinkingToggle(
  payload: Record<string, any>,
): Record<string, any> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const ctk = payload.chat_template_kwargs;
  if (ctk && typeof ctk === "object" && typeof ctk.thinking === "boolean") return undefined;
  const effort = payload.reasoning_effort;
  if (effort !== "none") return undefined;
  return {
    ...payload,
    chat_template_kwargs: { ...(ctk ?? {}), thinking: false },
  };
}
