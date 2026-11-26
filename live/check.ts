/**
 * Live checks against the real ModelArts MaaS gateway — the items the offline
 * suite cannot cover. NOT part of `npm test`; run explicitly with `npm run live`.
 *
 * Cost discipline (the whole point): every check is either a *rejected* request
 * (free by construction — a pre-inference 4xx is not billed) or a bounded
 * generation (`max_tokens: 8` on a ~5-token prompt). Nothing here generates to
 * "find a limit": caps were read from the gateway's own rejection text. Every
 * accepted call is itemized into the build ledger with the key's sha256/12.
 *
 * Measured caveat (build-ledger B1/B4/B5, 2026-11-26): on backends where
 * reasoning is excluded from the max_tokens budget, max_tokens=8 does NOT bound
 * total completion tokens (HK glm-5.3 produced 222). The ledger therefore
 * records the ACTUAL usage, not the requested cap.
 *
 * Keys: HUAWEI_MODELARTS_API_KEY + HUAWEI_MODELARTS_REGION (cn|hk) for a single
 * region, or `--env-file <secret.env>` to use KEY1 (hk, sha 66f7d432af9c) and
 * KEY3 (cn, sha 374ae375fbd0) from the workspace secret.env. KEY2 is dead on
 * both hosts (401 81003, byte-identical to a garbage bearer) and is not used.
 *
 * Checks:
 *   A. listing: GET /v2/models 200 per region; every catalog id for the region
 *      is listed (free).
 *   B. key oracle: a garbage bearer answers 401 ModelArts.81003 (free).
 *   C. cap oracle re-verify for the 4 measured models: absurd max_tokens is
 *      rejected with 400 naming the catalog ceiling (free; an unexpected 200
 *      fails loudly — it would be billed).
 *   D. bounded streaming generation through pi's REAL adapter per region
 *      (hk: glm-5.2, cn: deepseek-v4.1-flash), max_tokens 8, onPayload captured:
 *      wire shape asserted (max_tokens field, store:false, stream_options).
 *   E. thinking off through the real adapter + the hook: reasoning undefined
 *      -> payload carries reasoning_effort:"none" + chat_template_kwargs.
 *      thinking:false; bounded generation on ds-flash, reasoning_tokens must be 0
 *      (measured BA/BE 2026-11-27). glm-5.3 payload must carry NO thinking
 *      fields (asserted offline; here we just confirm the off request for
 *      glm-5.2 works).
 *   F. error path: garbage key through the real adapter -> errorMessage carries
 *      ModelArts.81003, our rewrite makes it readable, and pi's real classifier
 *      says non-retryable (free — the request 401s).
 *   G. listing diff: overlay candidates = listed − known (free).
 *
 * Prints [PASS]/[FAIL] per check; exit code 1 on any failure. Ledger:
 * --ledger <path> (default: the research build-ledger.json when present,
 * else live/build-ledger.jsonl in this package).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import { CATALOG, CATALOG_BY_ID } from "../catalog.ts";
import { rewriteErrorMessage, syncThinkingToggle } from "../errors.ts";
import {
  API_KEY_ENV_VAR,
  BASE_URL_ENV_VAR,
  HOSTS,
  PROVIDER_ID,
  REGION_ENV_VAR,
  buildModels,
  entryToModel,
  listingUrl,
  resolveBaseUrl,
  resolveRegion,
  type Region,
} from "../models.ts";
import { parseUnknownIds } from "../discovery.ts";

// --- args / keys -------------------------------------------------------------

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const envFile = argValue("--env-file");
const ledgerPath =
  argValue("--ledger") ??
  (() => {
    const research = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../research/providers/huawei-modelarts/raw/build-ledger.json",
    );
    return existsSync(dirname(research)) ? research : join(dirname(fileURLToPath(import.meta.url)), "build-ledger.jsonl");
  })();

interface KeyEntry {
  region: Region;
  key: string;
  label: string;
  sha12: string;
}

const keys: KeyEntry[] = [];
function addKey(region: Region, key: string, label: string) {
  const trimmed = key.trim();
  if (!trimmed) return;
  keys.push({
    region,
    key: trimmed,
    label,
    sha12: createHash("sha256").update(trimmed).digest("hex").slice(0, 12),
  });
}

if (envFile) {
  // secret.env: KEY1=<hk>, KEY2=<dead on both hosts>, KEY3=<cn>; never printed.
  const content = readFileSync(envFile, "utf8");
  const get = (name: string) => content.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? "";
  addKey("hk", get("KEY1"), "KEY1");
  addKey("cn", get("KEY3"), "KEY3");
  const k2 = createHash("sha256").update(get("KEY2").trim()).digest("hex").slice(0, 12);
  if (k2 !== "992cfefe51fe") console.error(`[warn] KEY2 fingerprint ${k2} != 992cfefe51fe (expected dead key)`);
}
{
  const envKey = process.env[API_KEY_ENV_VAR]?.trim();
  if (envKey) addKey(resolveRegion().region, envKey, API_KEY_ENV_VAR);
}
if (keys.length === 0) {
  console.error(
    `no key: set ${API_KEY_ENV_VAR} (+ ${REGION_ENV_VAR}) or pass --env-file <secret.env>`,
  );
  process.exit(2);
}

// --- ledger ------------------------------------------------------------------

interface LedgerRow {
  ts: string;
  phase: string;
  check: string;
  region: Region;
  key_label: string;
  key_sha256_12: string;
  method: string;
  url: string;
  http_status?: number;
  kind: string;
  bounded: boolean;
  max_tokens_sent?: number;
  usage?: unknown;
  error?: unknown;
  wire?: Record<string, unknown>;
  cost_usd: number;
  cost_note: string;
}

const rows: LedgerRow[] = [];
function ledger(row: Omit<LedgerRow, "ts" | "phase" | "cost_usd" | "cost_note">) {
  rows.push({
    ts: new Date().toISOString(),
    phase: "plugin-live-check",
    cost_usd: 0,
    cost_note: "not reported in-band (no cost header/body field exists); derived-only accounting, see research report.md",
    ...row,
  });
}
function flushLedger() {
  if (ledgerPath.endsWith(".jsonl")) {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  } else {
    let existing: any = { provider: "Huawei ModelArts MaaS", calls: [] };
    try {
      existing = JSON.parse(readFileSync(ledgerPath, "utf8"));
    } catch {
      /* first write */
    }
    existing.calls = [...(existing.calls ?? []), ...rows];
    writeFileSync(ledgerPath, JSON.stringify(existing, null, 2));
  }
  console.log(`[ledger] ${rows.length} row(s) -> ${ledgerPath}`);
}

// --- harness -----------------------------------------------------------------

let failures = 0;
function report(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rawFetch(
  key: KeyEntry,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: any; text: string }> {
  const resp = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${key.key}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await resp.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text.slice(0, 500);
  }
  return { status: resp.status, body: parsed, text };
}

const api = openAICompletionsApi();

function modelFor(region: Region, id: string): Model<"openai-completions"> {
  const baseUrl = resolveBaseUrl(undefined, region);
  const entry = CATALOG_BY_ID.get(id);
  if (!entry) throw new Error(`no catalog entry ${id}`);
  return entryToModel(entry, baseUrl, 6.7252) as Model<"openai-completions">;
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * One bounded streaming turn through pi's real adapter, with onPayload capture
 * and the same syncThinkingToggle the hook applies. maxTokens bounds the
 * request; usage comes from pi's parsed stream (never re-read from raw SSE).
 */
async function boundedTurn(
  key: KeyEntry,
  model: Model<"openai-completions">,
  options: { reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max"; maxTokens?: number },
  checkName: string,
): Promise<{ payload: Record<string, any>; usage: Usage | undefined; stopReason: string | undefined; errorMessage?: string }> {
  let payload: Record<string, any> | undefined;
  const transcript = normalizeContext({
    systemPrompt: "You are a terse assistant.",
    messages: [{ role: "user", content: "Say hi in one word.", timestamp: Date.now() }],
  });
  const stream = api.streamSimple(model, transcript, {
    apiKey: key.key,
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 8,
    onPayload: (body) => {
      const fixed = syncThinkingToggle(body as Record<string, any>);
      payload = (fixed ?? body) as Record<string, any>;
      return fixed;
    },
    fetch: (async (url: any, init: any) => {
      const resp = await fetch(url, init);
      ledger({
        check: checkName,
        region: key.region,
        key_label: key.label,
        key_sha256_12: key.sha12,
        method: "POST",
        url: String(url),
        http_status: resp.status,
        kind: resp.ok ? "bounded_generation" : "rejected",
        bounded: true,
        max_tokens_sent: options.maxTokens ?? 8,
        // JSON round-trip: pi assigns literal undefined to some fields, and `key in body`
        // would lie about the wire bytes (only JSON.stringify drops them).
        wire: payload ? pickWire(JSON.parse(JSON.stringify(payload))) : undefined,
      });
      return resp;
    }) as unknown as typeof fetch,
  });
  let usage: Usage | undefined;
  let stopReason: string | undefined;
  let errorMessage: string | undefined;
  for await (const event of stream) {
    if (event.type === "done") {
      usage = event.message.usage;
      stopReason = event.message.stopReason;
    } else if (event.type === "error") {
      errorMessage = event.error.errorMessage;
      stopReason = "error";
    }
  }
  assert(payload);
  // JSON round-trip: pi assigns literal undefined to some fields, and `key in body`
  // lies about the wire bytes — only JSON.stringify drops them.
  const wirePayload = JSON.parse(JSON.stringify(payload));
  const last = rows[rows.length - 1];
  if (usage) last.usage = usage;
  if (errorMessage) last.error = { message: errorMessage.slice(0, 300) };
  return { payload: wirePayload, usage, stopReason, errorMessage };
}

function pickWire(payload: Record<string, any>): Record<string, unknown> {
  return {
    max_tokens: payload.max_tokens,
    max_completion_tokens: payload.max_completion_tokens,
    store: payload.store,
    stream: payload.stream,
    stream_options: payload.stream_options,
    reasoning_effort: payload.reasoning_effort,
    chat_template_kwargs: payload.chat_template_kwargs,
    has_prompt_cache_key: "prompt_cache_key" in payload,
    has_prompt_cache_retention: "prompt_cache_retention" in payload,
  };
}

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

// --- checks ------------------------------------------------------------------

async function main() {
  console.log(`live checks against ModelArts MaaS — keys: ${keys.map((k) => `${k.label}(${k.region},sha ${k.sha12})`).join(", ")}`);
  console.log(`cost classes: A/B/C/F/G free (rejected or listing GETs); D/E bounded generations max_tokens<=8, ledgered.\n`);

  for (const key of keys) {
    const baseUrl = resolveBaseUrl(undefined, key.region);
    const host = HOSTS[key.region];
    console.log(`\n=== region ${key.region} (${host}) ===`);

    // A. listing
    {
      const r = await rawFetch(key, "GET", listingUrl(baseUrl));
      ledger({ check: "A-listing", region: key.region, key_label: key.label, key_sha256_12: key.sha12, method: "GET", url: listingUrl(baseUrl), http_status: r.status, kind: "free_listing", bounded: false });
      const ok = r.status === 200 && Array.isArray(r.body?.data);
      const listed: string[] = ok ? r.body.data.map((d: any) => d.id) : [];
      const baseline = buildModels(key.region, baseUrl).map((m) => m.id);
      const missing = baseline.filter((id) => !listed.includes(id));
      report(`A listing /v2/models 200, all ${baseline.length} catalog ids listed`, ok && missing.length === 0, ok ? `listed ${listed.length} ids; missing: ${missing.join(",") || "none"}` : `status ${r.status}`);
      // G. listing diff
      const unknowns = parseUnknownIds(r.body);
      report("G listing diff: overlay candidates are unknowns-only", unknowns.every((id) => !baseline.includes(id)), `candidates: ${unknowns.join(", ") || "none"}`);
      await sleep(700);
    }

    // B. garbage key oracle (free)
    {
      const r = await rawFetch(key, "GET", listingUrl(baseUrl), undefined, { authorization: "Bearer garbage-token-for-oracle" });
      ledger({ check: "B-garbage-key", region: key.region, key_label: key.label, key_sha256_12: key.sha12, method: "GET", url: listingUrl(baseUrl), http_status: r.status, kind: "free", bounded: false, error: r.body?.error ?? r.body?.error_code });
      report("B garbage bearer -> 401 ModelArts.81003", r.status === 401 && /81003/.test(JSON.stringify(r.body)), `status ${r.status}`);
      await sleep(700);
    }

    // C. cap oracle for the 4 measured models (free rejections)
    for (const id of ["glm-5.2", "glm-5.3", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"]) {
      if (!buildModels(key.region, baseUrl).some((m) => m.id === id)) continue;
      const r = await rawFetch(key, "POST", `${baseUrl}/chat/completions`, {
        model: id,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 99_999_999,
      });
      ledger({ check: `C-cap-${id}`, region: key.region, key_label: key.label, key_sha256_12: key.sha12, method: "POST", url: `${baseUrl}/chat/completions`, http_status: r.status, kind: "free_cap_oracle", bounded: false, max_tokens_sent: 99_999_999, error: r.body?.error });
      const expected = CATALOG_BY_ID.get(id)!.maxTokens;
      const msg = JSON.stringify(r.body?.error?.message ?? "");
      const named = new RegExp(`between 0 and ${expected}\\b`).test(msg);
      report(
        `C cap oracle ${id} -> 400 naming ${expected}`,
        r.status === 400 && named,
        r.status === 200 ? "ACCEPTED — would be billed, cap oracle dead for this id" : `status ${r.status}, msg: ${msg.slice(0, 120)}`,
      );
      await sleep(700);
    }

    // D/E. bounded generations through the real adapter
    const genModel = key.region === "hk" ? "glm-5.2" : "deepseek-v4.1-flash";
    {
      const m = modelFor(key.region, genModel);
      const t = await boundedTurn(key, m, { reasoning: "low", maxTokens: 8 }, "D-bounded-on");
      const wireOk =
        t.payload.max_tokens === 8 &&
        !("max_completion_tokens" in t.payload) &&
        t.payload.stream === true &&
        t.payload.store === false &&
        !("prompt_cache_key" in t.payload);
      report(
        `D bounded streaming turn ${genModel} (max_tokens 8) via real adapter`,
        t.stopReason !== "error" && t.usage !== undefined && wireOk,
        `stop=${t.stopReason} usage=${JSON.stringify(t.usage && { in: t.usage.input, out: t.usage.output, cacheRead: t.usage.cacheRead })} wire ok=${wireOk}${t.errorMessage ? ` err=${t.errorMessage.slice(0, 120)}` : ""}`,
      );
      await sleep(700);
    }
    {
      const m = modelFor(key.region, genModel);
      const t = await boundedTurn(key, m, { maxTokens: 8 }, "E-bounded-off"); // reasoning undefined = off
      const wireOk =
        t.payload.reasoning_effort === "none" &&
        (t.payload.chat_template_kwargs as any)?.thinking === false;
      const reasoningTokens = (t.usage as any)?.reasoning ?? null;
      report(
        `E thinking off: reasoning_effort:none + chat_template_kwargs.thinking:false on the wire, reasoning_tokens=0 in usage`,
        wireOk && t.stopReason !== "error" && reasoningTokens === 0,
        `wire ok=${wireOk} stop=${t.stopReason} reasoning=${reasoningTokens} out=${t.usage?.output}`,
      );
      await sleep(700);
    }

    // F. error path through the real adapter with a garbage key (free: 401)
    {
      const m = modelFor(key.region, genModel);
      let errorMessage: string | undefined;
      const transcript = normalizeContext({
        systemPrompt: "s",
        messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
      });
      const stream = api.streamSimple(m, transcript, {
        apiKey: "garbage-token-for-oracle",
        maxTokens: 8,
        fetch: (async (url: any, init: any) => {
          const resp = await fetch(url, init);
          ledger({ check: "F-bad-key-adapter", region: key.region, key_label: key.label, key_sha256_12: key.sha12, method: "POST", url: String(url), http_status: resp.status, kind: "free_rejected", bounded: true, max_tokens_sent: 8, error: { note: "garbage key" } });
          return resp;
        }) as unknown as typeof fetch,
      });
      for await (const event of stream) {
        if (event.type === "error") errorMessage = event.error.errorMessage;
      }
      const rewritten = errorMessage ? rewriteErrorMessage(errorMessage) : null;
      const msg: AssistantMessage = {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: PROVIDER_ID,
        model: genModel,
        usage: ZERO_USAGE,
        stopReason: "error",
        errorMessage: rewritten ?? errorMessage ?? "",
        timestamp: Date.now(),
      };
      report(
        "F bad key through real adapter -> 81003, rewritten, non-retryable",
        !!errorMessage && /81003/.test(errorMessage) && !!rewritten && !isRetryableAssistantError(msg),
        `raw=${errorMessage?.slice(0, 100)} rewritten=${rewritten?.slice(0, 100)}`,
      );
    }
  }

  flushLedger();
  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  try {
    flushLedger();
  } catch {}
  process.exitCode = 1;
});
