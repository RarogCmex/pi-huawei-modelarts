/**
 * Catalog → pi `Model` conversion, plus region/surface/base-URL resolution.
 *
 * Two things pi cannot infer for ModelArts MaaS:
 *
 *  1. Region. MaaS is two deployments with region-scoped keys; the plugin
 *     registers ONE provider id (`modelarts`) and picks the host from
 *     HUAWEI_MODELARTS_REGION (cn|hk, default cn), overridable wholesale with
 *     HUAWEI_MODELARTS_BASE_URL. The chat surface path is switchable with
 *     HUAWEI_MODELARTS_SURFACE (openai|v1|v2 — all three paths exist on both
 *     hosts and speak the same dialect, measured 2026-11-26).
 *
 *  2. Currency. MaaS bills in CNY; pi's ModelCost is USD per 1M tokens. We
 *     convert at the house rate (DEFAULT_CNY_PER_USD = 6.7252, 2026-09-15,
 *     shared with the other CNY siblings so cost reports stay comparable),
 *     overridable per session via HUAWEI_MODELARTS_CNY_PER_USD — a stale
 *     hardcoded rate is a silently wrong cost report.
 */

import type { Model, ModelCost, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import {
  CATALOG,
  DEEPSEEK_EFFORT,
  FORCED_THINKER,
  GLM_EFFORT,
  type CatalogEntry,
  type CnyPrice,
  type GatewayApi,
  type Region,
} from "./catalog.ts";

export type { GatewayApi, Region } from "./catalog.ts";

export const PROVIDER_ID = "modelarts";
export const PROVIDER_NAME = "Huawei ModelArts MaaS";

/** Regional hosts (keys are region-scoped — measured 2026-11-26). */
export const HOSTS: Record<Region, string> = {
  cn: "https://api.modelarts-maas.com",
  hk: "https://api-ap-southeast-1.modelarts-maas.com",
};

/** Chat surface paths — all exist on both hosts (measured 2026-11-26). */
export const SURFACE_PATHS = {
  openai: "/openai/v1",
  v1: "/v1",
  v2: "/v2",
} as const;
export type Surface = keyof typeof SURFACE_PATHS;

export const API_KEY_ENV_VAR = "HUAWEI_MODELARTS_API_KEY";
export const REGION_ENV_VAR = "HUAWEI_MODELARTS_REGION";
export const SURFACE_ENV_VAR = "HUAWEI_MODELARTS_SURFACE";
export const BASE_URL_ENV_VAR = "HUAWEI_MODELARTS_BASE_URL";
export const CNY_PER_USD_ENV_VAR = "HUAWEI_MODELARTS_CNY_PER_USD";

/** Where API keys are created/managed (vendor doc, not a deep console link). */
export const API_KEYS_DOC_URL =
  "https://support.huaweicloud.com/intl/en-us/api-maas/CreateApiKeV2.html";

/**
 * CNY per 1 USD. House rate shared with the other CNY-billed siblings
 * (pi-bigmodel, 2026-09-15) so cost reports stay comparable across plugins.
 * Overridable per session via HUAWEI_MODELARTS_CNY_PER_USD.
 */
export const DEFAULT_CNY_PER_USD = 6.7252;

/** Precision so a ¥0.016 cache tier stays non-zero after conversion. */
const USD_DECIMALS = 1e6;

export type EnvReader = (name: string) => string | undefined;
const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

export function cnyPerUsd(env: EnvReader = processEnv): number {
  const raw = env(CNY_PER_USD_ENV_VAR);
  const parsed = raw === undefined ? Number.NaN : Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CNY_PER_USD;
}

export function cnyToUsd(cny: number, rate: number): number {
  return Math.round((cny / rate) * USD_DECIMALS) / USD_DECIMALS;
}

function toCost(cny: CnyPrice, rate: number): ModelCost {
  return {
    input: cnyToUsd(cny.input, rate),
    output: cnyToUsd(cny.output, rate),
    cacheRead: cnyToUsd(cny.cacheRead, rate),
    // MaaS publishes no separate cache-write price (automatic prefix cache).
    cacheWrite: 0,
  };
}

/**
 * Region from HUAWEI_MODELARTS_REGION. Returns {requested, recognized} so the
 * entry point can warn about a typo'd value from session_start (there is no
 * notify at registration time — pitfalls P52): an unrecognized value falls
 * back to the default `cn` and still registers.
 */
export function resolveRegion(env: EnvReader = processEnv): {
  region: Region;
  requested?: string;
  recognized: boolean;
} {
  const raw = env(REGION_ENV_VAR)?.trim().toLowerCase();
  if (!raw) return { region: "cn", recognized: true };
  if (raw === "cn" || raw === "hk") return { region: raw, requested: raw, recognized: true };
  return { region: "cn", requested: raw, recognized: false };
}

/** Chat surface from HUAWEI_MODELARTS_SURFACE (openai|v1|v2, default openai). */
export function resolveSurface(env: EnvReader = processEnv): {
  surface: Surface;
  requested?: string;
  recognized: boolean;
} {
  const raw = env(SURFACE_ENV_VAR)?.trim().toLowerCase();
  if (!raw) return { surface: "openai", recognized: true };
  if (raw in SURFACE_PATHS) return { surface: raw as Surface, requested: raw, recognized: true };
  return { surface: "openai", requested: raw, recognized: false };
}

/**
 * API base URL (the chat-completions prefix). HUAWEI_MODELARTS_BASE_URL wins
 * outright (proxy/mirror); otherwise host + surface path.
 */
export function resolveBaseUrl(
  env: EnvReader = processEnv,
  region: Region = resolveRegion(env).region,
  surface: Surface = resolveSurface(env).surface,
): string {
  const override = env(BASE_URL_ENV_VAR)?.trim().replace(/\/+$/, "");
  if (override) return override;
  return HOSTS[region] + SURFACE_PATHS[surface];
}

/** Documented model listing: GET {host}/v2/models (both hosts, measured). */
export function listingUrl(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin + "/v2/models";
  } catch {
    return baseUrl.replace(/\/+$/, "") + "/../v2/models";
  }
}

/**
 * Compatibility flags for the MaaS chat surfaces. Auto-detection classifies
 * *.modelarts-maas.com as a vanilla OpenAI endpoint, which is wrong in one
 * place and unprobed in two:
 *
 *  - maxTokensField "max_tokens": the auto default is max_completion_tokens.
 *    Measured: max_tokens=8 is ACCEPTED with 200 on both hosts for every probed
 *    model (build-ledger B1-B6/BF), while the cap-oracle rejections show the
 *    validator names max_completion_tokens only on some CN backends — the
 *    field pi must send is max_tokens.
 *  - supportsReasoningEffort is pinned per model (openpangu ignores the field
 *    entirely — measured — so it gets false; the effort models get true).
 *  - supportsDeveloperRole false: only OpenAI's own API gets `developer` by
 *    default and every host accepts `system`; pinned explicitly.
 *  - supportsStore true: `store:false` measured ACCEPTED (200, build-ledger
 *    BF_hk_store, 2026-11-27) — pi's auto default is kept, pinned for the wire
 *    test.
 *  - supportsLongCacheRetention false: prompt_cache_retention is not
 *    documented for MaaS; prefix caching is automatic with no disclosed TTL,
 *    so promptCache stays undefined (no cache warming — billed requests).
 *  - supportsStrictMode false: unknown OpenAI-compatible endpoints already
 *    default to false in pi (0.87+, #9816); pinned.
 *  - supportsUsageInStreaming / supportsFinishReason stay true (measured:
 *    usage arrives in the final chunk, finish_reason present).
 */
export const CHAT_COMPAT: OpenAICompletionsCompat = {
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
  supportsReasoningEffort: true,
  supportsDeveloperRole: false,
  supportsStore: true,
  supportsLongCacheRetention: false,
  supportsStrictMode: false,
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresThinkingAsText: false,
  supportsOpenAIGrammarTools: false,
};

/**
 * openpangu models: reasoning_effort is silently IGNORED by the backend
 * (bogus value -> 200 with reasoning; "none" -> reasoning_tokens=176,
 * measured 2026-11-27), so the field is not sent at all and pi's
 * "chat-template" thinkingFormat emits `chat_template_kwargs: {thinking}`
 * directly — the toggle proven effective (reasoning_tokens=0 when false).
 */
export const CHAT_TEMPLATE_COMPAT: OpenAICompletionsCompat = {
  ...CHAT_COMPAT,
  thinkingFormat: "chat-template",
  chatTemplateKwargs: { thinking: { $var: "thinking.enabled" } },
  supportsReasoningEffort: false,
};

export type ModelArtsModel = Model<GatewayApi>;

export function entryToModel(
  entry: CatalogEntry,
  baseUrl: string,
  rate: number,
): ModelArtsModel {
  const compat: OpenAICompletionsCompat =
    entry.thinking.kind === "chat-template" ? CHAT_TEMPLATE_COMPAT : CHAT_COMPAT;
  const model: Model<"openai-completions"> = {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: entry.thinking.kind !== "none",
    // The map is gated on the thinking kind here so a map next to
    // reasoning:false can never ship (a self-contradicting claim only a test
    // would catch).
    thinkingLevelMap:
      entry.thinking.kind === "effort"
        ? entry.thinking.levels
        : entry.thinking.kind === "forced"
          ? FORCED_THINKER
          : undefined,
    input: entry.input,
    cost: toCost(entry.cny, rate),
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat,
  };
  // openpangu-2.0-pro input-size price band: pi cost tiers key on
  // inputTokensAbove ("highest matching threshold applies to the full
  // request"), which matches the vendor's <32K / >=32K split.
  if (entry.id === "openpangu-2.0-pro") {
    model.cost = {
      ...model.cost,
      tiers: [
        {
          inputTokensAbove: 32_768,
          input: cnyToUsd(1.2, rate),
          output: cnyToUsd(4.8, rate),
          cacheRead: cnyToUsd(1.2, rate),
          cacheWrite: 0,
        },
      ],
    };
  }
  return model;
}

/** Baseline for one region: the curated ids listed in that region. */
export function buildModels(
  region: Region,
  baseUrl: string,
  rate: number = cnyPerUsd(),
): ModelArtsModel[] {
  return CATALOG.filter((entry) => entry.regions.includes(region)).map((entry) =>
    entryToModel(entry, baseUrl, rate),
  );
}

// --- family heuristics for ids the live overlay discovers -------------------

export const UNKNOWN_MODEL_DEFAULTS = {
  contextWindow: 32_768,
  maxTokens: 4_096,
} as const;

/** Conservative guesses per measured family (caps from the 2026-11-26 oracle). */
export function guessContext(id: string): number {
  if (/^deepseek-v4/i.test(id)) return 1_000_000;
  if (/arkts/i.test(id)) return 198_000;
  if (/^glm[-.]?5/i.test(id)) return 1_000_000;
  if (/^openpangu/i.test(id)) return 512_000;
  return UNKNOWN_MODEL_DEFAULTS.contextWindow;
}

export function guessMaxTokens(id: string): number {
  if (/^deepseek-v4/i.test(id)) return 393_216;
  if (/^(glm|openpangu)/i.test(id)) return 131_072;
  return UNKNOWN_MODEL_DEFAULTS.maxTokens;
}

/**
 * Thinking guess for an unseen id: the measured families all reason by default.
 * glm/deepseek take reasoning_effort (identity map); openpangu only the
 * chat-template toggle; a truly unknown family gets no thinking control at
 * all (reasoning:false, no map — an unmeasured id gets no thinking claim).
 */
export function guessThinking(id: string): CatalogEntry["thinking"] {
  if (/^openpangu/i.test(id)) return { kind: "chat-template" };
  if (/^(glm|deepseek)/i.test(id)) return { kind: "effort", levels: GLM_EFFORT };
  return { kind: "none" };
}

/**
 * Overlay model for a discovered id the catalog does not know. Cost stays zero
 * (never an invented price), the window comes from the family guess (small
 * default for unknown families so compaction fires early). When the HK listing
 * carries limit fields (context_length/max_output_tokens), they win over the
 * guess — they are the vendor's own numbers.
 */
export function unknownModelToModel(
  id: string,
  baseUrl: string,
  listingFields?: { context_length?: unknown; max_output_tokens?: unknown },
): ModelArtsModel {
  const contextWindow =
    typeof listingFields?.context_length === "number" && listingFields.context_length > 0
      ? listingFields.context_length
      : guessContext(id);
  const maxTokens =
    typeof listingFields?.max_output_tokens === "number" && listingFields.max_output_tokens > 0
      ? listingFields.max_output_tokens
      : guessMaxTokens(id);
  const entry: CatalogEntry = {
    id,
    name: id,
    regions: ["cn", "hk"],
    contextWindow,
    maxTokens,
    input: ["text"],
    thinking: guessThinking(id),
    cny: { input: 0, output: 0, cacheRead: 0 },
  };
  return entryToModel(entry, baseUrl, DEFAULT_CNY_PER_USD);
}

// Re-exported for the discovery overlay's family guesses.
export { DEEPSEEK_EFFORT, GLM_EFFORT };
