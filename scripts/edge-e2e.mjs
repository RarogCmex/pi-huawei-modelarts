/**
 * End-to-end check of the edge-5xx layer — localhost only, no external network.
 *
 * What it proves that the unit suite cannot: the wrapped `ProviderStreams` are
 * accepted by pi-ai's REAL `openai-completions` adapter (the injected
 * `options.fetch` reaches `new OpenAI({ fetch })`), the OpenAI SDK's POST is
 * re-issued with a byte-identical body, and an unrecoverable flood of 502 pages
 * comes out of the real adapter as a message that the error layer classifies and
 * rewrites.
 *
 * A tiny HTTP server plays the gateway: two CloudWAF `502` pages (copied
 * byte-for-byte from session `01a221a2-80cc-7`, 2026-11-28), then a real SSE
 * completion. Scenario 2 never recovers, to check the exhausted path.
 *
 * Run: `npm run e2e:edge` (not part of `npm test`; the suite's no-network preload
 * would replace the `fetch` this script needs).
 */

import assert from "node:assert/strict";
import http from "node:http";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { buildModelArtsProvider } from "../provider.ts";
import { rewriteErrorMessage, isGatewayError } from "../errors.ts";
import { DEFAULT_TRANSPORT_RETRY, withTransportRetry } from "../retry.ts";

const HTML_502 =
  "\r\n<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n" +
  "<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>CloudWAF</center>\r\n</body>\r\n</html>\r\n";

const SSE = [
  `data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"glm-5.2","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}`,
  `data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"glm-5.2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`,
  "data: [DONE]",
  "",
].join("\n\n");

/** 5 ms floor keeps the run instant; the production floor is 2 s (retry.ts). */
const FAST = { ...DEFAULT_TRANSPORT_RETRY, minDelayMs: 5, maxDelayMs: 20 };
const CONTEXT = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };

async function serve(handle) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handle(body, res));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/openai/v1`, close: () => server.close() };
}

const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
}

check("a couple of 502 pages are re-issued and the turn succeeds", async () => {
  const bodies = [];
  const waits = [];
  const gateway = await serve((body, res) => {
    bodies.push(body);
    if (bodies.length <= 2) {
      res.writeHead(502, { "content-type": "text/html" });
      res.end(HTML_502);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(SSE);
  });
  try {
    const streams = withTransportRetry(openAICompletionsApi(), { ...FAST, onRetryScheduled: (info) => waits.push(info) }, () => undefined);
    const model = buildModelArtsProvider(streams, "cn", gateway.url).getModels().find((m) => m.id === "glm-5.2");
    const message = await streams.stream(model, CONTEXT, { apiKey: "test-key" }).result();

    assert.equal(bodies.length, 3, "two re-issues over the first attempt");
    assert.ok(bodies.every((body) => body === bodies[0]), "the re-issued request body is byte-identical");
    assert.deepEqual(waits.map((w) => [w.attempt, w.status]), [[1, 502], [2, 502]]);
    assert.equal(message.stopReason, "stop");
    assert.equal(message.content.filter((b) => b.type === "text").map((b) => b.text).join(""), "OK");
  } finally {
    gateway.close();
  }
});

check("an unrecoverable grid of 502s surfaces as a clarified, retryable error", async () => {
  let retries = 0;
  const gateway = await serve((_body, res) => {
    res.writeHead(502, { "content-type": "text/html" });
    res.end(HTML_502);
  });
  try {
    const streams = withTransportRetry(openAICompletionsApi(), { ...FAST, onRetryScheduled: () => retries++ }, () => undefined);
    const model = buildModelArtsProvider(streams, "cn", gateway.url).getModels().find((m) => m.id === "glm-5.2");
    const message = await streams.stream(model, CONTEXT, { apiKey: "test-key" }).result();

    assert.equal(retries, DEFAULT_TRANSPORT_RETRY.maxRetries, "the transport budget is spent exactly");
    assert.equal(message.stopReason, "error");
    const raw = message.errorMessage ?? "";
    assert.match(raw, /^502\b/, "pi's composed message keeps the status first");
    assert.match(raw, /CloudWAF/);

    const rewritten = rewriteErrorMessage(raw);
    assert.ok(rewritten, "the edge page is rewrite-worthy");
    assert.equal(isGatewayError(rewritten), true);
    assert.ok(rewritten.includes(raw), "the original text survives the rewrite");
    assert.equal(
      isRetryableAssistantError({ ...message, errorMessage: rewritten }),
      true,
      "pi must still retry the turn after our transport budget",
    );
  } finally {
    gateway.close();
  }
});

let failed = 0;
for (const { name, fn } of checks) {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
  } catch (error) {
    failed++;
    console.log(`[FAIL] ${name}\n       ${error instanceof Error ? error.message : String(error)}`);
  }
}
process.exit(failed === 0 ? 0 : 1);
