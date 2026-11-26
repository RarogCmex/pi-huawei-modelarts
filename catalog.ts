/**
 * Curated Huawei ModelArts MaaS catalog.
 *
 * MaaS is TWO regional deployments with REGION-SCOPED API keys (measured
 * 2026-11-26/27: a HK key answers 401 ModelArts.81003 on the mainland host and
 * vice versa, byte-identical to a garbage bearer):
 *
 *   cn  西南-贵阳一  https://api.modelarts-maas.com
 *   hk  中国-香港   https://api-ap-southeast-1.modelarts-maas.com
 *
 * Data provenance — every number carries its source and date; nothing is guessed
 * without a marker:
 *
 *   ids / region availability
 *       live GET /v2/models with a working key per region, 2026-11-26
 *       (research/providers/huawei-modelarts/raw/probe-log.jsonl):
 *       HK lists exactly 4 chat ids (glm-5.2, glm-5.3, deepseek-v4.1-flash,
 *       deepseek-v4.1-flash-1017); CN lists 24 (the 8 documented chat ids plus
 *       listing-only pseudo/non-chat ids — see EXCLUDED below). ZH 模型列表 page
 *       (updated 2026-11-18) documents the 8 CN chat ids.
 *   contextWindow
 *       the 4 HK-listed models: live listing field context_length=1000000
 *       (2026-11-26) — the vendor writes "1M" as 1000000, i.e. DECIMAL K for
 *       context. openpangu/arkts-spark: ZH docs 512K/198K, read as 512000/198000
 *       on the same decimal-K convention (documented, not measured).
 *   maxTokens (output cap)
 *       MEASURED by the cap oracle (absurd max_tokens=99999999 on a 1-token
 *       prompt -> 400 naming the ceiling; rejected requests are not billed),
 *       2026-11-26, both regions: glm-5.2/glm-5.3 = 131072, deepseek-v4.1-flash*
 *       = 393216. Matches the HK listing max_output_tokens exactly and the ZH
 *       docs' 128K/384K — so "128K" in the docs is BINARY (131072), unlike the
 *       decimal context figures. openpangu/arkts-spark caps are documented
 *       (128K/384K) and converted with the measured 128K=131072, 384K=393216
 *       mapping (marked derived).
 *   prices
 *       ZH billing page (CNY per 1M tokens, Guiyang), updated 2026-11-23,
 *       PEAK (P1) column booked — never the off-peak discount, so a cost report
 *       cannot under-report. The EN USD table exists but is NOT FX-consistent
 *       with the ZH table (GLM-5.2 $1.4/4.4 vs ¥8/28 at ~6.67) and its region
 *       applicability is unresolved — it is deliberately NOT used (see README
 *       § Pricing). HK applicability of the ZH table is likewise unresolved;
 *       the same table is published for both regions with that caveat.
 *   thinking
 *       measured 2026-11-26/27 (bounded max_tokens=8 probes + free enum
 *       rejections; see research/.../raw/build-ledger.json):
 *       - reasoning_effort enums: glm-5.2 = [none,minimal,low,medium,high,xhigh,max];
 *         deepseek v4.1 (flash + 1017) = [none,minimal,low,medium,high,xhigh,ultra,max];
 *         glm-5.3 = [low,high,max] and "none" is REJECTED (400) — forced thinker;
 *         openpangu ACCEPTS but IGNORES reasoning_effort (bogus value -> 200 with
 *         reasoning; "none" -> 176 reasoning tokens) — its only thinking control
 *         is chat_template_kwargs.thinking (proven: false -> reasoning_tokens=0).
 *       - chat_template_kwargs.thinking:false is behaviourally effective on
 *         glm-5.2, deepseek-v4.1-flash and openpangu-2.0-flash (reasoning_tokens=0).
 *       - thinking is ON by default on every model (reasoning_content without any
 *         flag, 2026-11-26).
 *
 * Deliberately NOT in the catalog (see SKIP_MODEL_IDS / EXCLUDED_ID_RE in
 * discovery.ts and README § "Not registered"):
 *   - glm-5.1, deepseek-v4-flash — decommissioned (stop-sale 2026-10-23, offline
 *     2026-11-16; vendor notice 2026-10-16).
 *   - kimi-k3.1-pro, glm-5.3-flash — present in the CN listing but chat rejects
 *     them with 404 ModelArts.81009 "Invalid model." (measured 2026-11-26).
 *   - every non-chat id of the CN /v1 listing (pixverse/*, vidu/*, qwen-image*,
 *     bge-*) — media/embedding surfaces; /openai/v1/embeddings and
 *     /openai/v1/completions are 404 APIG.0101 on both hosts (measured).
 *   - router/pseudo/test ids (glm-5.2-router, *-test*, kimi-*, *-qianfan/-bnt/
 *     -host, deepseek-v4-pro, qwen3-32b, ...) — unverified; the overlay filter
 *     keeps them out.
 */

import type { ThinkingLevelMap } from "@earendil-works/pi-ai";

/** The two regional deployments. Keys do not cross between them. */
export type Region = "cn" | "hk";

/** pi speaks the OpenAI chat-completions shape on every MaaS surface. */
export type GatewayApi = "openai-completions";

/** CNY per 1M tokens (the currency the ZH billing page lists). */
export interface CnyPrice {
  input: number;
  output: number;
  cacheRead: number;
}

/**
 * How a model exposes reasoning — a discriminated union, translated to pi
 * fields in exactly one place (models.ts entryToModel):
 *
 *  - "effort":        top-level `reasoning_effort` (validated enum) plus the
 *                     `chat_template_kwargs.thinking` toggle synced by the
 *                     before_provider_request hook (index.ts).
 *  - "chat-template": only `chat_template_kwargs: {thinking: bool}` — measured:
 *                     openpangu silently ignores reasoning_effort, so pi must
 *                     not send it (supportsReasoningEffort: false) and pi's
 *                     "chat-template" thinkingFormat emits the toggle itself.
 *  - "forced":        thinking cannot be disabled (glm-5.3: "disabled" -> 400,
 *                     "none" -> 400). All-null thinkingLevelMap: no thinking
 *                     field is ever sent and the vendor default (ON) applies.
 */
export type ThinkingControl =
  | { kind: "none" } // no reasoning control (unmeasured overlay ids)
  | { kind: "effort"; levels: ThinkingLevelMap }
  | { kind: "chat-template" }
  | { kind: "forced" }; // all-null map: no thinking field is ever sent

export interface CatalogEntry {
  /** Exact id the chat surface accepts (case-sensitive; 81009 otherwise). */
  id: string;
  name: string;
  /** Regions where the id is listed (live /v2/models per region, 2026-11-26). */
  regions: readonly Region[];
  contextWindow: number;
  /** Measured (cap oracle) or derived output ceiling — see header. */
  maxTokens: number;
  input: ("text" | "image")[];
  thinking: ThinkingControl;
  /** CNY per 1M tokens, P1 peak, ZH billing page 2026-11-23. */
  cny: CnyPrice;
  /** pi's ModelCost has no notes field; this renders in the README table. */
  priceNote?: string;
}

/**
 * glm-5.2 effort enum measured 2026-11-27 (free bogus-value rejection):
 * [none, minimal, low, medium, high, xhigh, max] — identical to pi's level
 * vocabulary, so the map is the identity with off -> "none" (measured to
 * disable thinking: reasoning_tokens=0 on deepseek; documented for glm-5.2).
 * glm.5.2-arkts-spark is the same GLM family — enum not separately probed
 * (KEY3 has no access to it, 403 ModelArts.81004), marked family-guessed.
 */
export const GLM_EFFORT: ThinkingLevelMap = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * deepseek v4.1 enum measured 2026-11-27: [none, minimal, low, medium, high,
 * xhigh, ultra, max] — a superset of pi's levels, so the identity map (with
 * off -> "none", behaviourally effective on both regions 2026-11-27:
 * reasoning_tokens=0) is exact.
 */
export const DEEPSEEK_EFFORT: ThinkingLevelMap = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** glm-5.3: forced thinker — "none" and thinking.disabled both 400 (measured). */
export const FORCED_THINKER: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
  max: null,
};

const EFFORT = (levels: ThinkingLevelMap): ThinkingControl => ({ kind: "effort", levels });
const CHAT_TEMPLATE: ThinkingControl = { kind: "chat-template" };
const FORCED: ThinkingControl = { kind: "forced" };

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "glm-5.2",
    name: "GLM-5.2",
    regions: ["cn", "hk"],
    // live HK listing context_length=1000000 (2026-11-26); ZH docs 1M
    contextWindow: 1_000_000,
    // cap oracle 2026-11-26 both regions = HK listing max_output_tokens
    maxTokens: 131_072,
    input: ["text"],
    thinking: EFFORT(GLM_EFFORT),
    // ZH billing page 2026-11-23, P1 peak; cache column unpublished -> priced
    // at the input rate (conservative: never under-reports a cache hit)
    cny: { input: 8, output: 28, cacheRead: 8 },
    priceNote: "cache column unpublished for GLM-5.2; cacheRead priced at input (conservative). P1 peak booked, P2 off-peak 5.6/19.6 not used.",
  },
  {
    id: "glm-5.3",
    name: "GLM-5.3 (always thinks)",
    regions: ["cn", "hk"],
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    input: ["text"],
    // forced thinker: thinking.disabled -> 400 and reasoning_effort "none" ->
    // 400 "must be [low, high, max]" (measured 2026-11-26/27, both regions)
    thinking: FORCED,
    cny: { input: 8, output: 28, cacheRead: 2 },
  },
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash",
    regions: ["cn", "hk"],
    contextWindow: 1_000_000,
    maxTokens: 393_216, // cap oracle 2026-11-26 both regions (384K)
    input: ["text", "image"], // ZH docs: image understanding, <=600 images
    thinking: EFFORT(DEEPSEEK_EFFORT),
    cny: { input: 2, output: 8, cacheRead: 0.2 }, // P1; P2 night 1/4/0.1 not used
  },
  {
    id: "deepseek-v4.1-flash-1017",
    name: "DeepSeek-V4.1-Flash-1017",
    regions: ["cn", "hk"],
    contextWindow: 1_000_000,
    maxTokens: 393_216,
    input: ["text", "image"],
    thinking: EFFORT(DEEPSEEK_EFFORT),
    cny: { input: 2, output: 8, cacheRead: 0.04 }, // P1; P2 night 1/4/0.02 not used
  },
  {
    id: "glm.5.2-arkts-spark",
    name: "GLM-5.2-ArkTS-SPARK",
    regions: ["cn"],
    // ZH docs 198K context — decimal-K convention per the listing (derived)
    contextWindow: 198_000,
    // docs 128K output; 128K measured as 131072 on siblings -> derived
    maxTokens: 131_072,
    input: ["text"],
    // NOTE the dotted id: chat accepts "glm.5.2-arkts-spark" and REJECTS the
    // docs spelling "glm-5.2-arkts-spark" with 81009 (measured 2026-11-27).
    thinking: EFFORT(GLM_EFFORT), // family-guessed enum (KEY3 lacks access)
    cny: { input: 9.6, output: 33.6, cacheRead: 2.4 },
  },
  {
    id: "openpangu-2.0-flash",
    name: "openPangu-2.0-Flash",
    regions: ["cn"],
    contextWindow: 512_000, // ZH docs 512K, decimal-K (derived)
    maxTokens: 131_072, // docs 128K -> 131072 (derived)
    input: ["text"],
    // reasoning_effort silently ignored (measured); toggle = chat_template_kwargs
    thinking: CHAT_TEMPLATE,
    cny: { input: 0.8, output: 1.6, cacheRead: 0.2 },
  },
  {
    id: "openpangu-2.0-pro",
    name: "openPangu-2.0-Pro",
    regions: ["cn"],
    contextWindow: 512_000,
    maxTokens: 131_072,
    input: ["text"],
    thinking: CHAT_TEMPLATE,
    // docs: <32K input 0.8/3.2, >=32K 1.2/4.8; cache column ambiguous in the
    // extraction -> priced at base input (conservative). Expressed as a pi
    // cost tier on inputTokensAbove 32768 (see models.ts).
    cny: { input: 0.8, output: 3.2, cacheRead: 0.8 },
    priceNote: "input>=32K tier 1.2/4.8 (see cost.tiers); cache column ambiguous in source, priced at input. KEY3 measured without access (403 ModelArts.81004) — per-key entitlement.",
  },
  {
    id: "openpangu-2.1-pro",
    name: "openPangu-2.1-Pro",
    regions: ["cn"],
    contextWindow: 512_000,
    maxTokens: 393_216, // docs 384K -> 393216 (derived)
    input: ["text"],
    thinking: CHAT_TEMPLATE,
    cny: { input: 0.8, output: 3.2, cacheRead: 0.016 },
    priceNote: "KEY3 measured without access (403 ModelArts.81004, 2026-11-27) — per-key entitlement, kept in the catalog (fail-open).",
  },
];

export const CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.id, entry]),
);
