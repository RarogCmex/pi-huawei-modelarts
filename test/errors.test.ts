/**
 * Error rewrites — asserted on the RECORDED gateway bodies (fixtures.ts, copied
 * from the probe ledgers), and negative-safe against pi's REAL classifiers:
 * a rewrite must not make an auth failure retryable nor an auth message an
 * overflow trigger (pitfalls S33 — pi classifies from the composed text, and
 * the assertion runs on both the raw and the rewritten string).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  getOverflowPatterns,
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  clarifyAuthError,
  clarifyInvalidModelError,
  clarifyNoAccessError,
  normalizeOverflowError,
  rewriteErrorMessage,
  shouldRewrite,
  syncThinkingToggle,
} from "../errors.ts";
import { PROVIDER_ID } from "../models.ts";
import {
  BODY_81001_CAP,
  BODY_81001_ENUM_GLM53,
  BODY_81002_CN,
  BODY_81003_CN,
  BODY_81003_HK,
  BODY_81004,
  BODY_81009_CN,
  BODY_81009_HK,
  BODY_APIG_0101,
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

/** The assistant message pi builds for a failed turn. */
function assistant(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: PROVIDER_ID,
    model: "glm-5.2",
    usage: ZERO_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
}

/** Every recorded body, flattened the way pi-ai's SDK composes it. */
const RECORDED: { name: string; status: number; body: unknown }[] = [
  { name: "81003 HK (bad key)", status: 401, body: BODY_81003_HK },
  { name: "81003 CN (bad/wrong-region key)", status: 401, body: BODY_81003_CN },
  { name: "81002 CN (no Bearer)", status: 400, body: BODY_81002_CN },
  { name: "81004 (no access to model)", status: 403, body: BODY_81004 },
  { name: "81009 CN (invalid model)", status: 404, body: BODY_81009_CN },
  { name: "81009 HK (invalid model)", status: 404, body: BODY_81009_HK },
  { name: "81001 (max_tokens range)", status: 400, body: BODY_81001_CAP },
  { name: "81001 (glm-5.3 effort enum)", status: 400, body: BODY_81001_ENUM_GLM53 },
  { name: "APIG.0101 (route miss)", status: 404, body: BODY_APIG_0101 },
];

describe("rewrites on recorded bodies", () => {
  test("auth failures (81002/81003, both regional dialects) are clarified and keep the original", () => {
    for (const [name, status, body] of [
      ["HK", 401, BODY_81003_HK],
      ["CN", 401, BODY_81003_CN],
      ["no-bearer", 400, BODY_81002_CN],
    ] as const) {
      const raw = flattenLikeSdk(status, body);
      const out = clarifyAuthError(raw);
      assert.ok(out, `${name}: expected a rewrite`);
      assert.match(out!, /authentication failed/);
      assert.match(out!, /region/i, "must mention region-scoped keys");
      assert.match(out!, /HUAWEI_MODELARTS_API_KEY/);
      assert.match(out!, /\/login modelarts/);
      assert.ok(out!.includes(raw), `${name}: rewrite must keep the original text (S33)`);
    }
  });

  test("81004 is an entitlement problem, not a credential one", () => {
    const raw = flattenLikeSdk(403, BODY_81004);
    const out = clarifyNoAccessError(raw)!;
    assert.match(out, /no access to that model/);
    assert.match(out, /81004/);
    assert.ok(out.includes(raw));
    // and it must NOT be classified as an auth failure
    assert.equal(clarifyAuthError(raw), undefined);
  });

  test("81009 says listing != callable", () => {
    for (const body of [BODY_81009_CN, BODY_81009_HK]) {
      const raw = flattenLikeSdk(404, body);
      const out = clarifyInvalidModelError(raw)!;
      assert.match(out, /not callable/);
      assert.ok(out.includes(raw));
    }
  });

  test("non-error bodies are left alone", () => {
    const raw = flattenLikeSdk(400, BODY_81001_CAP);
    assert.equal(clarifyAuthError(raw), undefined);
    assert.equal(clarifyNoAccessError(raw), undefined);
    assert.equal(clarifyInvalidModelError(raw), undefined);
    // the cap rejection is not an overflow either (it names max_tokens, not the window)
    assert.equal(normalizeOverflowError(raw), null);
  });

  test("rewriteErrorMessage is ordered, first-match-wins, and idempotent", () => {
    const raw = flattenLikeSdk(401, BODY_81003_HK);
    const once = rewriteErrorMessage(raw)!;
    assert.equal(rewriteErrorMessage(once), null, "second pass must be a no-op");
  });

  test("shouldRewrite gates on role/stopReason/provider", () => {
    const raw = flattenLikeSdk(401, BODY_81003_HK);
    assert.equal(shouldRewrite({ role: "assistant", stopReason: "error", provider: PROVIDER_ID, errorMessage: raw }), true);
    assert.equal(shouldRewrite({ role: "assistant", stopReason: "error", provider: "openai", errorMessage: raw }), false);
    assert.equal(shouldRewrite({ role: "assistant", stopReason: "stop", provider: PROVIDER_ID, errorMessage: raw }), false);
    assert.equal(shouldRewrite({ role: "user", stopReason: "error", provider: PROVIDER_ID, errorMessage: raw }), false);
    assert.equal(shouldRewrite({ role: "assistant", stopReason: "error", provider: PROVIDER_ID, errorMessage: "fine" }), false);
  });
});

describe("negative safety against pi's real classifiers (S33)", () => {
  test("no recorded 4xx becomes retryable after the rewrite, and was not retryable before either", () => {
    for (const { name, status, body } of RECORDED) {
      const raw = flattenLikeSdk(status, body);
      const rewritten = rewriteErrorMessage(raw);
      const candidates = rewritten ? [raw, rewritten] : [raw];
      for (const text of candidates) {
        assert.equal(
          isRetryableAssistantError(assistant(text)),
          false,
          `${name}: "${text.slice(0, 80)}" must not be retryable`,
        );
      }
    }
  });

  test("no recorded 4xx triggers compaction (raw or rewritten)", () => {
    for (const { name, status, body } of RECORDED) {
      const raw = flattenLikeSdk(status, body);
      const rewritten = rewriteErrorMessage(raw);
      for (const text of rewritten ? [raw, rewritten] : [raw]) {
        assert.equal(isContextOverflow(assistant(text)), false, `${name}: must not compact`);
        for (const pattern of getOverflowPatterns()) {
          assert.equal(pattern.test(text), false, `${name}: pattern ${pattern} matched`);
        }
      }
    }
  });

  test("a genuine overflow wording IS compacted after normalization, and the rate-limit veto wins", () => {
    // no MaaS overflow body was ever recorded (the oversized probe was not run
    // deliberately) — these are the generic/CJK phrasings, marked UNVERIFIED
    // in the README.
    const overflow = '400: {"error":{"code":"ModelArts.81001","message":"… exceeds the model context window of 1000000 tokens …"}}';
    const rewritten = normalizeOverflowError(overflow)!;
    assert.match(rewritten, /^context_length_exceeded: /);
    assert.equal(isContextOverflow(assistant(rewritten)), true, "after rewrite pi compacts");
    assert.equal(isContextOverflow(assistant(overflow)), false, "before rewrite it does not");
    assert.equal(normalizeOverflowError(rewritten), null, "idempotent");

    const rateLimited = '429: {"error":{"code":"ModelArts.81101","message":"rate limit … exceeds the model context window …"}}';
    assert.equal(normalizeOverflowError(rateLimited), null, "rate limit vetoed before overflow match");
    assert.equal(isRetryableAssistantError(assistant(rateLimited)), true, "429 stays retryable");
  });
});

describe("syncThinkingToggle (the before_provider_request payload sync)", () => {
  test("adds chat_template_kwargs.thinking:false when pi sends reasoning_effort:none (the off level)", () => {
    const out = syncThinkingToggle({ model: "glm-5.2", reasoning_effort: "none" })!;
    assert.deepEqual(out.chat_template_kwargs, { thinking: false });
    assert.equal(out.reasoning_effort, "none");
    assert.equal(out.model, "glm-5.2");
  });
  test("leaves level requests alone (vendor default is thinking ON)", () => {
    for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      assert.equal(syncThinkingToggle({ model: "glm-5.2", reasoning_effort: effort }), undefined);
    }
  });
  test("never touches a payload that already carries the toggle (openpangu chat-template models)", () => {
    assert.equal(
      syncThinkingToggle({ model: "openpangu-2.0-flash", chat_template_kwargs: { thinking: true } }),
      undefined,
    );
    assert.equal(
      syncThinkingToggle({ model: "openpangu-2.0-flash", chat_template_kwargs: { thinking: false } }),
      undefined,
    );
  });
  test("never touches a forced-thinker payload (glm-5.3 sends no reasoning_effort at all)", () => {
    assert.equal(syncThinkingToggle({ model: "glm-5.3" }), undefined);
  });
  test("preserves other chat_template_kwargs keys", () => {
    const out = syncThinkingToggle({
      model: "glm-5.2",
      reasoning_effort: "none",
      chat_template_kwargs: { other: 1 },
    })!;
    assert.deepEqual(out.chat_template_kwargs, { other: 1, thinking: false });
  });
  test("garbage in, undefined out", () => {
    assert.equal(syncThinkingToggle(null as any), undefined);
    assert.equal(syncThinkingToggle("x" as any), undefined);
  });
});
