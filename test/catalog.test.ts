/**
 * Catalog data invariants — the tests that catch a hand-edited row silently
 * breaking a rule. Data provenance lives in catalog.ts's header.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CATALOG, CATALOG_BY_ID, DEEPSEEK_EFFORT, FORCED_THINKER, GLM_EFFORT } from "../catalog.ts";
import { normalizeId } from "../discovery.ts";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

describe("catalog data invariants", () => {
  test("ids are unique, non-empty, and alias-unique after normalization", () => {
    const ids = CATALOG.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate id");
    const normalized = ids.map(normalizeId);
    assert.equal(new Set(normalized).size, normalized.length, "alias collision (dot/dash spelling)");
    for (const id of ids) assert.match(id, /^[a-z0-9][a-z0-9.\-]*$/i, `id shape: ${id}`);
  });

  test("every entry names at least one region and CATALOG_BY_ID agrees", () => {
    for (const entry of CATALOG) {
      assert.ok(entry.regions.length > 0, `${entry.id}: no region`);
      assert.ok(entry.regions.every((r) => r === "cn" || r === "hk"), `${entry.id}: bad region`);
      assert.equal(CATALOG_BY_ID.get(entry.id), entry);
    }
  });

  test("contextWindow >= maxTokens on every entry", () => {
    for (const entry of CATALOG) {
      assert.ok(
        entry.contextWindow >= entry.maxTokens,
        `${entry.id}: window ${entry.contextWindow} < cap ${entry.maxTokens}`,
      );
    }
  });

  test("measured caps match the 2026-11-26 cap oracle", () => {
    // glm-5.2/glm-5.3 -> 131072, deepseek-v4.1-flash* -> 393216 (both regions)
    assert.equal(CATALOG_BY_ID.get("glm-5.2")!.maxTokens, 131_072);
    assert.equal(CATALOG_BY_ID.get("glm-5.3")!.maxTokens, 131_072);
    assert.equal(CATALOG_BY_ID.get("deepseek-v4.1-flash")!.maxTokens, 393_216);
    assert.equal(CATALOG_BY_ID.get("deepseek-v4.1-flash-1017")!.maxTokens, 393_216);
  });

  test("prices are positive CNY/1M and cacheRead <= input (a hit never costs more)", () => {
    for (const entry of CATALOG) {
      assert.ok(entry.cny.input > 0, `${entry.id}: input price must be published, not zero`);
      assert.ok(entry.cny.output > 0, `${entry.id}: output price`);
      assert.ok(
        entry.cny.cacheRead <= entry.cny.input,
        `${entry.id}: cacheRead ${entry.cny.cacheRead} > input ${entry.cny.input}`,
      );
    }
  });

  test("only reasoning models declare a thinking control beyond none", () => {
    for (const entry of CATALOG) {
      assert.notEqual(entry.thinking.kind, "none", `${entry.id}: catalog entries are all reasoners`);
    }
  });

  test("effort maps are complete — every pi level is explicitly mapped or null (no leaks)", () => {
    for (const map of [GLM_EFFORT, DEEPSEEK_EFFORT, FORCED_THINKER]) {
      for (const level of LEVELS) {
        assert.ok(level in map, `map is missing "${level}" — pi would leak the raw level name`);
      }
    }
  });

  test("effort maps only use tokens the measured vendor enums contain", () => {
    // measured 2026-11-27: glm-5.2 [none..max]; deepseek v4.1 [none..ultra,max]
    const glmEnum = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    const dsEnum = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"]);
    for (const value of Object.values(GLM_EFFORT)) {
      assert.ok(value === null || glmEnum.has(value), `GLM map value ${value} not in measured enum`);
    }
    for (const value of Object.values(DEEPSEEK_EFFORT)) {
      assert.ok(value === null || dsEnum.has(value), `DS map value ${value} not in measured enum`);
    }
    // glm-5.3's measured enum is [low, high, max] and "none" is REJECTED — the
    // forced-thinker map must be all-null so nothing is ever sent.
    for (const level of LEVELS) assert.equal(FORCED_THINKER[level], null);
  });

  test("decommissioned and measured-rejected ids are not in the catalog", () => {
    for (const banned of ["glm-5.1", "deepseek-v4-flash", "kimi-k3.1-pro", "glm-5.3-flash"]) {
      assert.equal(CATALOG_BY_ID.has(banned), false, `${banned} must not be registered`);
    }
  });

  test("the arkts-spark entry uses the chat-accepted (dotted) spelling", () => {
    // measured 2026-11-27: chat accepts glm.5.2-arkts-spark (403 = exists),
    // rejects glm-5.2-arkts-spark with 81009
    assert.ok(CATALOG_BY_ID.has("glm.5.2-arkts-spark"));
    assert.equal(CATALOG_BY_ID.has("glm-5.2-arkts-spark"), false);
  });

  test("HK-listed ids are exactly the 4 measured on 2026-11-26", () => {
    const hk = CATALOG.filter((e) => e.regions.includes("hk")).map((e) => e.id).sort();
    assert.deepEqual(hk, [
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.2",
      "glm-5.3",
    ]);
  });

  test("CN baseline is the 8 documented chat ids", () => {
    const cn = CATALOG.filter((e) => e.regions.includes("cn")).map((e) => e.id).sort();
    assert.equal(cn.length, 8);
    for (const id of [
      "glm-5.2",
      "glm-5.3",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm.5.2-arkts-spark",
      "openpangu-2.0-flash",
      "openpangu-2.0-pro",
      "openpangu-2.1-pro",
    ]) {
      assert.ok(cn.includes(id), `missing CN id ${id}`);
    }
  });
});
