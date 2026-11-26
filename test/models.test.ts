/**
 * Region/surface/base-URL resolution, FX conversion and catalog→Model
 * conversion — pure-function tests with env injected.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CATALOG } from "../catalog.ts";
import {
  API_KEY_ENV_VAR,
  BASE_URL_ENV_VAR,
  CNY_PER_USD_ENV_VAR,
  CHAT_COMPAT,
  CHAT_TEMPLATE_COMPAT,
  DEFAULT_CNY_PER_USD,
  HOSTS,
  PROVIDER_ID,
  REGION_ENV_VAR,
  SURFACE_ENV_VAR,
  SURFACE_PATHS,
  buildModels,
  cnyPerUsd,
  cnyToUsd,
  entryToModel,
  guessContext,
  guessMaxTokens,
  guessThinking,
  listingUrl,
  resolveBaseUrl,
  resolveRegion,
  resolveSurface,
  unknownModelToModel,
} from "../models.ts";

const env = (vars: Record<string, string>) => (name: string) => vars[name];

describe("region resolution", () => {
  test("defaults to cn", () => {
    assert.deepEqual(resolveRegion(env({})), { region: "cn", recognized: true });
  });
  test("accepts cn and hk case-insensitively", () => {
    assert.equal(resolveRegion(env({ [REGION_ENV_VAR]: " HK " })).region, "hk");
    assert.equal(resolveRegion(env({ [REGION_ENV_VAR]: "cn" })).region, "cn");
  });
  test("an unrecognized value falls back to cn and reports recognized:false (P52)", () => {
    const r = resolveRegion(env({ [REGION_ENV_VAR]: "eu" }));
    assert.equal(r.region, "cn");
    assert.equal(r.recognized, false);
    assert.equal(r.requested, "eu");
  });
});

describe("surface and base URL resolution", () => {
  test("default surface is openai (/openai/v1)", () => {
    assert.deepEqual(resolveSurface(env({})), { surface: "openai", recognized: true });
    assert.equal(resolveBaseUrl(env({})), "https://api.modelarts-maas.com/openai/v1");
  });
  test("region hk switches the host, keys stay region-scoped", () => {
    assert.equal(
      resolveBaseUrl(env({ [REGION_ENV_VAR]: "hk" })),
      "https://api-ap-southeast-1.modelarts-maas.com/openai/v1",
    );
    assert.equal(HOSTS.hk, "https://api-ap-southeast-1.modelarts-maas.com");
  });
  test("surface switch selects the chat path on the same host", () => {
    assert.equal(
      resolveBaseUrl(env({ [SURFACE_ENV_VAR]: "v2" })),
      "https://api.modelarts-maas.com" + SURFACE_PATHS.v2,
    );
    assert.equal(
      resolveBaseUrl(env({ [SURFACE_ENV_VAR]: "v1", [REGION_ENV_VAR]: "hk" })),
      "https://api-ap-southeast-1.modelarts-maas.com/v1",
    );
  });
  test("an unrecognized surface falls back to openai and reports it", () => {
    const s = resolveSurface(env({ [SURFACE_ENV_VAR]: "responses" }));
    assert.equal(s.surface, "openai");
    assert.equal(s.recognized, false);
  });
  test("BASE_URL override wins, trimmed of trailing slashes", () => {
    assert.equal(
      resolveBaseUrl(env({ [BASE_URL_ENV_VAR]: " https://proxy.example.com/maas/// " })),
      "https://proxy.example.com/maas",
    );
    assert.equal(resolveBaseUrl(env({ [BASE_URL_ENV_VAR]: "   " })), HOSTS.cn + "/openai/v1");
  });
  test("listing URL is the host-root /v2/models on every surface", () => {
    assert.equal(listingUrl("https://api.modelarts-maas.com/openai/v1"), "https://api.modelarts-maas.com/v2/models");
    assert.equal(listingUrl("https://api-ap-southeast-1.modelarts-maas.com/v2"), "https://api-ap-southeast-1.modelarts-maas.com/v2/models");
  });
});

describe("FX conversion", () => {
  test("house rate 6.7252 (2026-09-15) is the default", () => {
    assert.equal(DEFAULT_CNY_PER_USD, 6.7252);
    assert.equal(cnyPerUsd(env({})), 6.7252);
  });
  test("env override wins; garbage falls back", () => {
    assert.equal(cnyPerUsd(env({ [CNY_PER_USD_ENV_VAR]: "7.1" })), 7.1);
    assert.equal(cnyPerUsd(env({ [CNY_PER_USD_ENV_VAR]: "abc" })), 6.7252);
    assert.equal(cnyPerUsd(env({ [CNY_PER_USD_ENV_VAR]: "-3" })), 6.7252);
  });
  test("conversion rounds to 6 decimals so a ¥0.016 tier stays non-zero", () => {
    assert.equal(cnyToUsd(0.016, 6.7252), 0.002379);
    assert.ok(cnyToUsd(0.016, 6.7252) > 0);
  });
});

describe("entryToModel", () => {
  const baseUrl = resolveBaseUrl(env({}));
  test("wires the provider identity, api and baseUrl", () => {
    const model = entryToModel(CATALOG[0], baseUrl, 6.7252);
    assert.equal(model.id, CATALOG[0].id);
    assert.equal(model.provider, PROVIDER_ID);
    assert.equal(model.api, "openai-completions");
    assert.equal(model.baseUrl, baseUrl);
    assert.equal(model.reasoning, true);
  });
  test("effort models get the openai thinking format and the level map", () => {
    const model = entryToModel(CATALOG.find((e) => e.id === "glm-5.2")!, baseUrl, 6.7252);
    assert.deepEqual(model.compat, CHAT_COMPAT);
    assert.equal(model.thinkingLevelMap?.off, "none");
    assert.equal(model.compat?.maxTokensField, "max_tokens");
    assert.equal(model.compat?.supportsReasoningEffort, true);
  });
  test("openpangu models get the chat-template format and no reasoning_effort field", () => {
    const model = entryToModel(CATALOG.find((e) => e.id === "openpangu-2.0-flash")!, baseUrl, 6.7252);
    assert.deepEqual(model.compat, CHAT_TEMPLATE_COMPAT);
    assert.equal(model.compat?.supportsReasoningEffort, false);
    assert.equal(model.compat?.thinkingFormat, "chat-template");
    assert.deepEqual(model.compat?.chatTemplateKwargs, { thinking: { $var: "thinking.enabled" } });
    assert.equal(model.thinkingLevelMap, undefined, "no map: openpangu ignores reasoning_effort (measured)");
  });
  test("glm-5.3 (forced thinker) gets the all-null map", () => {
    const model = entryToModel(CATALOG.find((e) => e.id === "glm-5.3")!, baseUrl, 6.7252);
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      assert.equal(model.thinkingLevelMap?.[level], null, `${level} must be null`);
    }
  });
  test("costs are CNY converted to USD/1M with cacheWrite 0", () => {
    const glm53 = entryToModel(CATALOG.find((e) => e.id === "glm-5.3")!, baseUrl, 6.7252);
    assert.equal(glm53.cost.input, cnyToUsd(8, 6.7252));
    assert.equal(glm53.cost.output, cnyToUsd(28, 6.7252));
    assert.equal(glm53.cost.cacheRead, cnyToUsd(2, 6.7252));
    assert.equal(glm53.cost.cacheWrite, 0);
  });
  test("openpangu-2.0-pro carries the >=32K input tier, sorted", () => {
    const model = entryToModel(CATALOG.find((e) => e.id === "openpangu-2.0-pro")!, baseUrl, 6.7252);
    assert.equal(model.cost.tiers?.length, 1);
    const tier = model.cost.tiers![0];
    assert.equal(tier.inputTokensAbove, 32_768);
    assert.equal(tier.input, cnyToUsd(1.2, 6.7252));
    assert.equal(tier.output, cnyToUsd(4.8, 6.7252));
    assert.ok(tier.input >= model.cost.input, "tier cost must not be below base");
  });
  test("promptCache is never declared — TTL undisclosed, warming is billed", () => {
    for (const entry of CATALOG) {
      assert.equal(entryToModel(entry, baseUrl, 6.7252).promptCache, undefined);
    }
  });
});

describe("buildModels per region", () => {
  const baseUrl = resolveBaseUrl(env({}));
  test("hk baseline is the 4 HK-listed ids", () => {
    assert.deepEqual(
      buildModels("hk", baseUrl).map((m) => m.id).sort(),
      ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "glm-5.2", "glm-5.3"],
    );
  });
  test("cn baseline is all 8 documented ids", () => {
    assert.equal(buildModels("cn", baseUrl).length, 8);
  });
  test("every baseline model carries the region baseUrl", () => {
    const hk = resolveBaseUrl(env({ [REGION_ENV_VAR]: "hk" }));
    for (const model of buildModels("hk", hk)) assert.equal(model.baseUrl, hk);
  });
});

describe("overlay guessers", () => {
  test("family guesses use the measured caps", () => {
    assert.equal(guessContext("deepseek-v4.2-pro"), 1_000_000);
    assert.equal(guessMaxTokens("deepseek-v4.2-pro"), 393_216);
    assert.equal(guessContext("glm-5.4"), 1_000_000);
    assert.equal(guessMaxTokens("glm-5.4"), 131_072);
    assert.equal(guessContext("openpangu-2.2"), 512_000);
    assert.equal(guessContext("something-new"), 32_768);
    assert.equal(guessMaxTokens("something-new"), 4_096);
  });
  test("thinking guesses: openpangu chat-template, glm/deepseek effort, unknown none", () => {
    assert.equal(guessThinking("openpangu-3.0").kind, "chat-template");
    assert.equal(guessThinking("glm-5.4").kind, "effort");
    assert.equal(guessThinking("deepseek-v4.2").kind, "effort");
    assert.equal(guessThinking("something-new").kind, "none");
  });
  test("unknownModelToModel: zero cost (never invented), conservative window, listing fields win", () => {
    const m = unknownModelToModel("qwen3-235b", "https://api.modelarts-maas.com/openai/v1");
    assert.equal(m.reasoning, false);
    assert.equal(m.thinkingLevelMap, undefined);
    assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(m.contextWindow, 32_768);
    const hk = unknownModelToModel("glm-5.4", "https://x/openai/v1", {
      context_length: 1_000_000,
      max_output_tokens: 131_072,
    });
    assert.equal(hk.contextWindow, 1_000_000);
    assert.equal(hk.maxTokens, 131_072);
    assert.equal(hk.reasoning, true, "glm family guesses reasoning by default (measured)");
  });
});
