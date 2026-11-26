/**
 * Live model discovery — the dynamic half of a semi-dynamic catalog.
 *
 * `GET /v2/models` is the documented listing on both hosts and needs the Bearer
 * key (measured 2026-11-26): HK returns 4 chat ids WITH limit fields
 * (context_length / max_input_tokens / max_output_tokens / version / status),
 * CN returns 24 ids with only id/object/created/owned_by. This module
 * implements `createProvider`'s `fetchModels`: pi merges the result per id over
 * the curated baseline and persists it.
 *
 * The overlay is deliberately **additive and unknowns-only**: known ids keep
 * their curated prices/caps (a live listing must not freeze today's rates), and
 * a failed or empty listing returns [] so the run degrades to "static catalog"
 * instead of "broken provider".
 *
 * "Known" means DECIDED: registered ∪ deliberately excluded, alias-normalised
 * (`glm.5.2-arkts-spark` and the docs spelling `glm-5.2-arkts-spark` are the
 * same model — chat accepts the dotted one, measured 2026-11-27), so a refresh
 * can neither re-add an excluded id nor add a rejected one back.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { CATALOG } from "./catalog.ts";
import { API_KEY_ENV_VAR, listingUrl, unknownModelToModel, type ModelArtsModel, type Region } from "./models.ts";

/** `GET /v2/models` body: {"object":"list","data":[{id, ...}]}. */
interface ModelsResponse {
  object?: string;
  data?: unknown[];
}

interface ListingEntry {
  id?: unknown;
  context_length?: unknown;
  max_output_tokens?: unknown;
}

/**
 * Exact ids that must never enter the picker, whatever the listing says:
 * decommissioned models, ids chat measured-rejected (81009), and the docs
 * spelling of the arkts-spark alias.
 */
export const SKIP_MODEL_IDS: ReadonlySet<string> = new Set([
  "glm-5.1", // decommissioned, offline 2026-11-16 (vendor notice 2026-10-16)
  "deepseek-v4-flash", // decommissioned, offline 2026-11-16
  "kimi-k3.1-pro", // in CN listing, chat-rejected 404 ModelArts.81009 (2026-11-26)
  "glm-5.3-flash", // in CN listing, chat-rejected 404 ModelArts.81009 (2026-11-26)
  "glm-5.2-arkts-spark", // docs spelling; chat accepts only glm.5.2-arkts-spark
]);

/**
 * Regex-level exclusions: non-chat modalities of the CN /v1 listing
 * (pixverse/*, vidu/*, qwen-image*, bge-*) and router/pseudo/test ids. The
 * regex is one of two independent signals — an id can be excluded for a reason
 * no regex can express, which is why SKIP_MODEL_IDS exists alongside it.
 */
export const EXCLUDED_ID_RE =
  /(pixverse|vidu|qwen[-_]?image|bge|rerank|embed|whisper|stt|tts|asr|ocr|translate|router|kimi|qianfan|-bnt|-host|-a3|harmony|-test|test-|deepseek-v4-pro)/i;

/** Alias normalisation: dots/spaces -> dashes, lowercased. */
export function normalizeId(id: string): string {
  return id.trim().toLowerCase().replace(/[.\s]+/g, "-");
}

const KNOWN: ReadonlySet<string> = new Set(
  [...CATALOG.map((entry) => normalizeId(entry.id)), ...SKIP_MODEL_IDS].map(normalizeId),
);

/** True when the id was already decided (registered or deliberately excluded). */
export function isKnownId(id: string): boolean {
  const normalized = normalizeId(id);
  return KNOWN.has(normalized) || EXCLUDED_ID_RE.test(id);
}

/** Pull listing entries out of a /v2/models body. Pure so it is testable offline. */
export function parseListing(payload: unknown): ListingEntry[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const entries: ListingEntry[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    entries.push(item as ListingEntry);
  }
  return entries;
}

/** Ids of the listing that are neither known nor regex-excluded. */
export function parseUnknownIds(payload: unknown): string[] {
  const ids: string[] = [];
  for (const entry of parseListing(payload)) {
    const id = entry.id;
    if (typeof id !== "string" || !id.trim()) continue;
    const trimmed = id.trim();
    if (isKnownId(trimmed)) continue;
    ids.push(trimmed);
  }
  return [...new Set(ids)];
}

/**
 * Overlay for discovered unknowns. Known ids are skipped so a plugin update to
 * curated prices/caps wins without waiting for a refresh.
 */
export function buildOverlay(
  payload: unknown,
  baseUrl: string,
): ModelArtsModel[] {
  const byId = new Map<string, ListingEntry>();
  for (const entry of parseListing(payload)) {
    if (typeof entry.id === "string") byId.set(entry.id, entry);
  }
  return parseUnknownIds(payload).map((id) => {
    const fields = byId.get(id);
    return unknownModelToModel(id, baseUrl, {
      context_length: fields?.context_length,
      max_output_tokens: fields?.max_output_tokens,
    });
  });
}

/** Resolve the effective key: pi's credential first, then the env var. */
export function resolveDiscoveryKey(
  context: RefreshModelsContext,
  env: (name: string) => string | undefined = (n) => process.env?.[n],
): string | undefined {
  const fromCredential =
    context.credential?.type === "api_key" ? context.credential.key?.trim() : undefined;
  const fromEnv = env(API_KEY_ENV_VAR)?.trim();
  return fromCredential || fromEnv || undefined;
}

/**
 * `fetchModels` implementation. Never throws: returning [] leaves the curated
 * baseline (and any persisted overlay) untouched. Bounded by its own abort
 * chained to pi's signal so a hung gateway cannot stall startup.
 */
export async function fetchModelArtsModels(
  baseUrl: string,
  _region: Region,
  context: RefreshModelsContext,
  timeoutMs = 8_000,
): Promise<ModelArtsModel[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];
  const key = resolveDiscoveryKey(context);
  if (!key) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(listingUrl(baseUrl), {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return buildOverlay(await response.json(), baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
