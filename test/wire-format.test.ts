/**
 * Wire-format tests.
 *
 * These drive pi's real `openai-completions` adapter — the same
 * `openAICompletionsApi()` `index.ts` registers — and capture the request body
 * through `onPayload`, applying the same `syncThinkingToggle` transform the
 * extension's `before_provider_request` hook applies (pi applies a returned
 * payload as a replacement). Nothing touches the network: `fetch` is a stub
 * that records the URL and throws.
 *
 * This is the test that matters most: every compat flag in models.ts exists to
 * change these bytes, and a wrong guess fails only at runtime against a paid
 * API. The catalog-wide audit loops every model × every thinking level and
 * asserts no pi-internal level name ever leaks to the wire and no forbidden
 * field is present.
 */

import assert from "node:assert/strict";
import test, { describe, afterEach } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type {
  AssistantMessage,
  Context,
  Model,
  ThinkingLevel,
  Tool,
  ToolResultMessage,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
// pi 1.5.0+: pi-ai no longer re-exports TypeBox; the builder comes from the
// host's bundled `typebox` (linked by scripts/link-pi.mjs).
import { Type } from "typebox";
import { CATALOG, type CatalogEntry } from "../catalog.ts";
import { syncThinkingToggle } from "../errors.ts";
import { DEFAULT_CNY_PER_USD, PROVIDER_ID, entryToModel, resolveBaseUrl } from "../models.ts";

const api = openAICompletionsApi();
const BASE_URL = resolveBaseUrl();

const weatherTool: Tool = {
  name: "get_weather",
  description: "Look up the weather for a city.",
  parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
};

function model(entry: CatalogEntry): Model<"openai-completions"> {
  return entryToModel(entry, BASE_URL, DEFAULT_CNY_PER_USD) as Model<"openai-completions">;
}

function context(overrides: Partial<Context> = {}): TranscriptContext {
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }],
    ...overrides,
  });
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toolTranscript(): TranscriptContext {
  const assistantMsg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Paris" } }],
    api: "openai-completions",
    provider: PROVIDER_ID,
    model: "glm-5.2",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const toolResult: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "get_weather",
    content: [{ type: "text", text: "Sunny, 22C" }],
    isError: false,
    timestamp: Date.now(),
  };
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    tools: [weatherTool],
    messages: [
      { role: "user", content: "Weather in Paris?", timestamp: Date.now() },
      assistantMsg,
      toolResult,
      { role: "user", content: "Continue.", timestamp: Date.now() },
    ],
  });
}

let requestedUrl: string | undefined;
afterEach(() => {
  requestedUrl = undefined;
});

/**
 * Run a stream to its (expected) failure and return the body it would have
 * sent, with the hook transform applied inside onPayload exactly where pi
 * applies it. The body is JSON round-tripped on purpose: pi assigns several
 * fields the literal value `undefined`, so a `key in body` check would lie
 * about the wire bytes.
 */
async function capture(
  target: Model<"openai-completions">,
  options: {
    reasoning?: ThinkingLevel; // undefined = the off level
    maxTokens?: number;
    tools?: Tool[];
    toolRoundTrip?: boolean;
  } = {},
): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const transcript = options.toolRoundTrip ? toolTranscript() : context({ tools: options.tools });
  const stream = api.streamSimple(target, transcript, {
    apiKey: "test-key",
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 2048,
    onPayload: (body) => {
      const fixed = syncThinkingToggle(body as Record<string, any>);
      payload = (fixed ?? body) as Record<string, any>;
      return fixed;
    },
    fetch: ((url: any) => {
      requestedUrl = String(url);
      throw new Error("network blocked by test");
    }) as unknown as typeof fetch,
  });
  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") break;
  }
  assert.ok(payload, "adapter never built a request payload");
  return JSON.parse(JSON.stringify(payload));
}

const LEVELS: (ThinkingLevel | undefined)[] = [
  undefined, // off
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

describe("request shape common to every ModelArts model", () => {
  test("posts to the surface's chat completions endpoint", async () => {
    await capture(model(CATALOG[0]));
    assert.equal(requestedUrl, "https://api.modelarts-maas.com/openai/v1/chat/completions");
  });

  test("uses max_tokens, never max_completion_tokens (measured accepted on both hosts)", async () => {
    const body = await capture(model(CATALOG[0]), { maxTokens: 4096 });
    assert.equal(body.max_tokens, 4096);
    assert.equal("max_completion_tokens" in body, false);
  });

  test("streams with usage; store:false is sent (measured accepted, BF_hk_store)", async () => {
    const body = await capture(model(CATALOG[0]));
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(body.store, false);
  });

  test("never sends prompt_cache_key / prompt_cache_retention (TTL undisclosed)", async () => {
    const body = await capture(model(CATALOG[0]), { tools: [weatherTool] });
    for (const field of ["prompt_cache_key", "prompt_cache_retention", "priority"]) {
      assert.equal(field in body, false, `${field} must not be sent`);
    }
  });

  test("uses the system role, not developer", async () => {
    const body = await capture(model(CATALOG[0]));
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages.some((m: any) => m.role === "developer"), false);
  });

  test("sends plain function tools without strict; tool round-trip shape", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "glm-5.2")!), {
      tools: [weatherTool],
      toolRoundTrip: true,
    });
    assert.equal(body.tools.length, 1);
    const fn = body.tools[0].function;
    assert.equal(fn.name, "get_weather");
    assert.equal("strict" in fn, false);
    const toolMsg = body.messages.find((m: any) => m.role === "tool");
    assert.equal(toolMsg.tool_call_id, "call_1");
    assert.equal(toolMsg.content, "Sunny, 22C");
    assert.equal("name" in toolMsg, false, "requiresToolResultName is false");
  });
});

describe("catalog-wide wire audit: every model × every thinking level", () => {
  for (const entry of CATALOG) {
    describe(entry.id, () => {
      for (const level of LEVELS) {
        test(`level ${level ?? "off"} produces a valid MaaS body`, async () => {
          const body = await capture(model(entry), { reasoning: level });
          assert.equal(body.model, entry.id);
          assert.equal(body.stream, true);
          // no pi-internal level name may ever leak onto the wire
          const effort = body.reasoning_effort;
          if (entry.thinking.kind === "effort") {
            if (level === undefined) {
              assert.equal(effort, "none", "off maps to the measured disable token");
              assert.deepEqual(body.chat_template_kwargs, { thinking: false }, "hook adds the proven toggle");
            } else {
              assert.equal(effort, level, "identity map onto the measured enum");
              assert.equal(body.chat_template_kwargs, undefined, "level requests keep the vendor default (on)");
            }
          } else if (entry.thinking.kind === "chat-template") {
            assert.equal("reasoning_effort" in body, false, "openpangu ignores the field — never sent");
            assert.equal(body.chat_template_kwargs?.thinking, level !== undefined);
          } else {
            // forced thinker (glm-5.3): nothing may be sent at any level
            assert.equal("reasoning_effort" in body, false, "glm-5.3 sends no reasoning_effort");
            assert.equal("chat_template_kwargs" in body, false, "glm-5.3 sends no thinking toggle (disabled is a 400)");
          }
          for (const value of [effort, body.chat_template_kwargs?.thinking]) {
            if (typeof value === "string") {
              assert.ok(!["off", "xhigh-leak"].includes(value));
              assert.match(value, /^[a-z]+$/, `suspicious token ${value}`);
            }
          }
        });
      }
    });
  }
});

describe("per-model pins", () => {
  test("glm-5.2 off: reasoning_effort none + chat_template_kwargs.thinking false (both measured effective)", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "glm-5.2")!), { reasoning: undefined });
    assert.equal(body.reasoning_effort, "none");
    assert.deepEqual(body.chat_template_kwargs, { thinking: false });
  });
  test("deepseek-v4.1-flash off: same pair (reasoning_effort:none measured effective on both regions)", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "deepseek-v4.1-flash")!), { reasoning: undefined });
    assert.equal(body.reasoning_effort, "none");
    assert.deepEqual(body.chat_template_kwargs, { thinking: false });
  });
  test("openpangu off: only the chat-template toggle (reasoning_effort is ignored by the backend)", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "openpangu-2.0-flash")!), { reasoning: undefined });
    assert.equal("reasoning_effort" in body, false);
    assert.deepEqual(body.chat_template_kwargs, { thinking: false });
  });
  test("openpangu level: toggle true, still no reasoning_effort", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "openpangu-2.0-flash")!), { reasoning: "high" });
    assert.equal("reasoning_effort" in body, false);
    assert.deepEqual(body.chat_template_kwargs, { thinking: true });
  });
  test("glm-5.3 at max: no thinking fields at all (forced thinker, all-null map)", async () => {
    const body = await capture(model(CATALOG.find((e) => e.id === "glm-5.3")!), { reasoning: "max" });
    assert.equal("reasoning_effort" in body, false);
    assert.equal("chat_template_kwargs" in body, false);
  });
});
