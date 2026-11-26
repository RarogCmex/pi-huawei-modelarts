/**
 * Provider assembly.
 *
 * Split out from `index.ts` so it loads under plain Node (and `node --test`):
 * everything here resolves through pi-ai's core entrypoint. The one symbol that
 * does not — `openAICompletionsApi`, which pi's loader serves from the compat
 * entrypoint — is injected by `index.ts` instead of imported here.
 */

import {
  createProvider,
  envApiKeyAuth,
  type ApiKeyAuth,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { fetchModelArtsModels } from "./discovery.ts";
import {
  API_KEY_ENV_VAR,
  API_KEYS_DOC_URL,
  buildModels,
  listingUrl,
  PROVIDER_ID,
  PROVIDER_NAME,
  resolveBaseUrl,
  resolveRegion,
  resolveSurface,
  type EnvReader,
  type GatewayApi,
  type Region,
} from "./models.ts";

export { API_KEYS_DOC_URL };
export const API_KEY_AUTH_NAME = "Huawei ModelArts MaaS API key";

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/**
 * Zero-inference key verdict, measured 2026-11-26/27: GET /v2/models answers
 * 200 for a working key and 401 ModelArts.81003 for a bad one on BOTH hosts —
 * and keys are region-scoped, so a 401 here also means "key of the other
 * region" (the HK/CN dialects of 81003 differ, which the rewrite names).
 * Pure classifier, unit-tested offline.
 */
export interface ProbeResult {
  accepted: boolean;
  rejected: boolean;
  status: number;
  detail: string;
}

export function classifyProbeResponse(status: number, body: string): ProbeResult {
  const detail = body.trim().slice(0, 300);
  if (status === 200) return { accepted: true, rejected: false, status, detail };
  if (status === 401 || status === 403) {
    return { accepted: false, rejected: true, status, detail };
  }
  return { accepted: false, rejected: false, status, detail };
}

/** Never throws: a network failure or unexpected status leaves the key usable. */
export async function probeKey(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = 8_000,
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(listingUrl(baseUrl), {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    const body = await response.text();
    return classifyProbeResponse(response.status, body);
  } catch {
    return { accepted: false, rejected: false, status: 0, detail: "probe failed (offline?)" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stored-key-then-env resolution with two MaaS touches: the key-creation doc
 * during `/login`, zero-inference validation before saving (a bad or
 * wrong-region key is rejected up front instead of failing later with the same
 * opaque 401), and whitespace trimming on both paths (a pasted trailing newline
 * is the same 401 as a revoked key).
 */
export function modelArtsApiKeyAuth(baseUrl: string): ApiKeyAuth {
  const base = envApiKeyAuth(API_KEY_AUTH_NAME, [API_KEY_ENV_VAR]);
  return {
    ...base,

    async login(interaction) {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message:
          "Create a ModelArts MaaS API key in the Huawei Cloud console (keys are REGION-scoped: " +
          "a CN key does not work on the HK host and vice versa):",
        links: [{ url: API_KEYS_DOC_URL, label: "MaaS API key docs" }],
      });
      const entered = await interaction.prompt({
        type: "secret",
        message: API_KEY_AUTH_NAME,
        placeholder: "paste the key",
      });
      interaction.signal.throwIfAborted();
      const key = entered.trim();
      if (!key) throw new Error("No API key entered.");
      // No shape check: MaaS does not publish a key prefix, and rejecting on a
      // guessed shape would lock users out the moment the format changes.
      const probe = await probeKey(baseUrl, key, globalThis.fetch);
      if (probe.rejected) {
        throw new Error(
          `The key was rejected (HTTP ${probe.status}) by ${listingUrl(baseUrl)}. ` +
            "Check that the key belongs to the region selected by HUAWEI_MODELARTS_REGION " +
            "(cn|hk) and is still active.",
        );
      }
      // 200 = accepted; anything else (offline, unexpected) fails open: save.
      return { type: "api_key", key };
    },

    async resolve(input) {
      const resolved = await base.resolve(input);
      const key = resolved?.auth.apiKey?.trim();
      if (!resolved || !key) return undefined;
      return { ...resolved, auth: { ...resolved.auth, apiKey: key } };
    },
  };
}

/**
 * Build the `modelarts` provider for one region.
 *
 * `models` is the curated region baseline, always present and never
 * network-dependent. `fetchModels` layers live discovery on top: pi merges the
 * overlay per id and persists it, so a new id appears without a plugin edit
 * while a failed listing degrades to the baseline.
 *
 * Only the `openai-completions` surface is registered. `/v1/chat/completions`,
 * `/v2/chat/completions` and `/anthropic/v1/messages` exist on both hosts
 * (measured 2026-11-26) but serve the same models with no new capability —
 * they are reachable via HUAWEI_MODELARTS_SURFACE for the chat paths and
 * recorded as "exists, deliberately not registered" for Anthropic in the
 * README. `/openai/v1/responses` is 404 APIG.0101 on both hosts (measured
 * 2026-11-27), so there is no dormant Responses machinery to carry.
 */
export function buildModelArtsProvider(
  api: ProviderStreams,
  region: Region = resolveRegion(processEnv).region,
  baseUrl: string = resolveBaseUrl(processEnv, region, resolveSurface(processEnv).surface),
): Provider<GatewayApi> {
  return createProvider<GatewayApi>({
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    baseUrl,
    auth: { apiKey: modelArtsApiKeyAuth(baseUrl) },
    models: buildModels(region, baseUrl),
    fetchModels: (context) => fetchModelArtsModels(baseUrl, region, context),
    api: { "openai-completions": api },
  });
}
