/**
 * Discovery overlay: parsing, the known/excluded predicate (alias-normalised),
 * additive unknowns-only merge, and the never-throw fetchModels contract.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { CATALOG } from "../catalog.ts";
import {
  EXCLUDED_ID_RE,
  SKIP_MODEL_IDS,
  buildOverlay,
  fetchModelArtsModels,
  isKnownId,
  normalizeId,
  parseListing,
  parseUnknownIds,
  resolveDiscoveryKey,
} from "../discovery.ts";
import { API_KEY_ENV_VAR } from "../models.ts";

/** CN /v2 listing body, recorded 2026-11-26 (probe A_cn_openai_k3). */
const CN_LISTING = {
  object: "list",
  data: [
    { id: "deepseek-v4.1-flash", object: "list", created: 0, owned_by: "system" },
    { id: "glm-5.3", object: "list", created: 0, owned_by: "system" },
    { id: "kimi-k3.1-pro", object: "list", created: 0, owned_by: "system" },
    { id: "glm-5.2", object: "list", created: 0, owned_by: "system" },
    { id: "kimi-k3-test-1009", object: "list", created: 0, owned_by: "system" },
    { id: "openpangu-2.1-pro", object: "list", created: 0, owned_by: "system" },
    { id: "deepseek-v4.1-flash-qianfan", object: "list", created: 0, owned_by: "system" },
    { id: "openpangu-2.0-pro", object: "list", created: 0, owned_by: "system" },
    { id: "glm-5.2-router", object: "list", created: 0, owned_by: "system" },
    { id: "deepseek-v4.1-flash-1017", object: "list", created: 0, owned_by: "system" },
    { id: "glm.5.2-arkts-spark", object: "list", created: 0, owned_by: "system" },
    { id: "glm-5.3-flash", object: "list", created: 0, owned_by: "system" },
    { id: "deepseek-v4-flash", object: "list", created: 0, owned_by: "system" },
    { id: "glm-5.1", object: "list", created: 0, owned_by: "system" },
    { id: "qwen3-32b", object: "list", created: 0, owned_by: "system" },
  ],
};

/** HK /v2 listing body, recorded 2026-11-26 (probe A_hk_openai_k1) — with limit fields. */
const HK_LISTING = {
  object: "list",
  data: [
    { id: "glm-5.2", context_length: 1_000_000, max_output_tokens: 131_072, status: "active" },
    { id: "deepseek-v4.1-flash-1017", context_length: 1_000_000, max_output_tokens: 393_216 },
    { id: "deepseek-v4.1-flash", context_length: 1_000_000, max_output_tokens: 393_216 },
    { id: "glm-5.3", context_length: 1_000_000, max_output_tokens: 131_072 },
    { id: "glm-5.4", context_length: 1_000_000, max_output_tokens: 131_072 }, // hypothetical new id
  ],
};

/** CN /v1 listing extras (non-chat), recorded 2026-11-26 (probe R2). */
const CN_V1_ONLY = ["pixverse/pixverse-v6-t2v", "vidu/viduq3-pro_text2video", "qwen-image", "bge-m3"];

describe("normalizeId / isKnownId", () => {
  test("dot and dash spellings of arkts-spark normalize to one key", () => {
    assert.equal(normalizeId("glm.5.2-arkts-spark"), normalizeId("glm-5.2-arkts-spark"));
    assert.ok(isKnownId("glm.5.2-arkts-spark"), "catalog id is known");
    assert.ok(isKnownId("glm-5.2-arkts-spark"), "docs spelling is known (alias) and never re-added");
  });
  test("decommissioned and chat-rejected ids are known-excluded", () => {
    for (const id of SKIP_MODEL_IDS) assert.ok(isKnownId(id), `${id} must be known-excluded`);
  });
  test("non-chat and pseudo ids are regex-excluded", () => {
    for (const id of CN_V1_ONLY) assert.ok(EXCLUDED_ID_RE.test(id), `${id} should be excluded`);
    for (const id of ["glm-5.2-router", "kimi-k3-1019", "deepseek-v4.1-flash-bnt", "deepseek-v4-pro"]) {
      assert.ok(isKnownId(id), `${id} must be known-excluded`);
    }
  });
  test("every catalog id is known", () => {
    for (const entry of CATALOG) assert.ok(isKnownId(entry.id));
  });
  test("a genuinely new id is not known", () => {
    assert.equal(isKnownId("glm-5.4"), false);
  });
});

describe("parseListing / parseUnknownIds", () => {
  test("garbage in, empty out", () => {
    assert.deepEqual(parseListing(null), []);
    assert.deepEqual(parseListing({}), []);
    assert.deepEqual(parseListing({ data: "nope" }), []);
    assert.deepEqual(parseUnknownIds("nope"), []);
    assert.deepEqual(parseUnknownIds({ data: [{ id: 42 }, { id: "  " }, null] }), []);
  });
  test("CN listing: every curated id is known; unknowns are only the undecided ones", () => {
    const unknowns = parseUnknownIds(CN_LISTING);
    for (const entry of CATALOG) assert.ok(!unknowns.includes(entry.id));
    assert.ok(!unknowns.includes("kimi-k3.1-pro"), "chat-rejected id must not come back");
    assert.ok(!unknowns.includes("glm-5.3-flash"));
    assert.ok(!unknowns.includes("deepseek-v4-flash"), "decommissioned");
    assert.ok(!unknowns.includes("glm.5.2-arkts-spark"), "known via alias");
    // qwen3-32b matches no exclusion regex and was never probed -> additive unknown
    assert.ok(unknowns.includes("qwen3-32b"));
  });
  test("HK listing with a new id yields exactly that id", () => {
    assert.deepEqual(parseUnknownIds(HK_LISTING), ["glm-5.4"]);
  });
});

describe("buildOverlay", () => {
  const baseUrl = "https://api.modelarts-maas.com/openai/v1";
  test("additive and unknowns-only: known ids keep curated data", () => {
    const overlay = buildOverlay(HK_LISTING, baseUrl);
    assert.equal(overlay.length, 1);
    assert.equal(overlay[0].id, "glm-5.4");
    assert.equal(overlay[0].provider, "modelarts");
    assert.equal(overlay[0].api, "openai-completions");
    assert.equal(overlay[0].baseUrl, baseUrl);
  });
  test("HK listing limit fields win over the family guess", () => {
    const [m] = buildOverlay(HK_LISTING, baseUrl);
    assert.equal(m.contextWindow, 1_000_000);
    assert.equal(m.maxTokens, 131_072);
  });
  test("CN listing (no fields) falls back to the family guess, zero cost", () => {
    const overlay = buildOverlay(CN_LISTING, baseUrl);
    const qwen = overlay.find((m) => m.id === "qwen3-32b")!;
    assert.equal(qwen.contextWindow, 32_768);
    assert.deepEqual(qwen.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(qwen.reasoning, false, "unmeasured id gets no thinking claim");
  });
  test("empty/failed listing produces an empty overlay", () => {
    assert.deepEqual(buildOverlay({}, baseUrl), []);
    assert.deepEqual(buildOverlay(null, baseUrl), []);
  });
});

describe("resolveDiscoveryKey", () => {
  const ctx = (credential?: any): RefreshModelsContext =>
    ({ credential, allowNetwork: true, signal: new AbortController().signal }) as RefreshModelsContext;
  test("credential first, env second, both trimmed", () => {
    assert.equal(resolveDiscoveryKey(ctx({ type: "api_key", key: " cred " }), () => " env "), "cred");
    assert.equal(resolveDiscoveryKey(ctx(undefined), (n) => (n === API_KEY_ENV_VAR ? " env " : undefined)), "env");
    assert.equal(resolveDiscoveryKey(ctx(undefined), () => undefined), undefined);
    assert.equal(resolveDiscoveryKey(ctx({ type: "api_key", key: "  " }), () => undefined), undefined);
  });
});

describe("fetchModelArtsModels never throws", () => {
  const baseUrl = "https://api.modelarts-maas.com/openai/v1";
  const makeCtx = (over: Partial<RefreshModelsContext> = {}): RefreshModelsContext =>
    ({
      credential: { type: "api_key", key: "k" },
      allowNetwork: true,
      signal: new AbortController().signal,
      ...over,
    }) as RefreshModelsContext;

  test("offline start (allowNetwork false) returns [] without fetching", async () => {
    assert.deepEqual(await fetchModelArtsModels(baseUrl, "cn", makeCtx({ allowNetwork: false })), []);
  });
  test("no key returns []", async () => {
    assert.deepEqual(
      await fetchModelArtsModels(baseUrl, "cn", makeCtx({ credential: undefined }), 50),
      [],
    );
  });
  test("401/500/non-JSON all return []", async () => {
    for (const status of [401, 500]) {
      const original = globalThis.fetch;
      globalThis.fetch = (async () => new Response("nope", { status })) as unknown as typeof fetch;
      try {
        assert.deepEqual(await fetchModelArtsModels(baseUrl, "cn", makeCtx()), []);
      } finally {
        globalThis.fetch = original;
      }
    }
  });
  test("fetch throwing returns []", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    try {
      assert.deepEqual(await fetchModelArtsModels(baseUrl, "cn", makeCtx()), []);
    } finally {
      globalThis.fetch = original;
    }
  });
  test("a good listing returns the overlay and hits /v2/models with Bearer", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      seenUrl = String(url);
      seenAuth = init?.headers?.authorization ?? "";
      return new Response(JSON.stringify(HK_LISTING), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const overlay = await fetchModelArtsModels(
        "https://api-ap-southeast-1.modelarts-maas.com/openai/v1",
        "hk",
        makeCtx(),
      );
      assert.equal(seenUrl, "https://api-ap-southeast-1.modelarts-maas.com/v2/models");
      assert.equal(seenAuth, "Bearer k");
      assert.deepEqual(overlay.map((m) => m.id), ["glm-5.4"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
