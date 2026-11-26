# pi-huawei-modelarts

pi provider plugin for **Huawei ModelArts MaaS** — registers the provider id
`modelarts` with a curated, measured catalog over the OpenAI-compatible chat
surface, Bearer API-key auth with a region switch, a live `/v2/models` overlay,
and a readable ModelArts error layer.

## Regions and keys

MaaS is **two regional deployments with region-scoped keys** (measured
2026-11-26: a HK key answers `401 ModelArts.81003` on the mainland host and vice
versa, byte-identical to a garbage bearer):

| region | env value | host |
|---|---|---|
| CN 西南-贵阳一 (Guiyang) | `cn` (default) | `https://api.modelarts-maas.com` |
| HK 中国-香港 | `hk` | `https://api-ap-southeast-1.modelarts-maas.com` |

```bash
export HUAWEI_MODELARTS_API_KEY=<key for ONE region>
export HUAWEI_MODELARTS_REGION=cn        # or hk; default cn
# optional overrides:
export HUAWEI_MODELARTS_SURFACE=openai   # openai (default, /openai/v1) | v1 | v2 — all exist on both hosts
export HUAWEI_MODELARTS_BASE_URL=…       # wholesale override (proxy/mirror)
export HUAWEI_MODELARTS_CNY_PER_USD=6.7252  # FX override; default is the house rate 6.7252 (2026-09-15)
```

Auth is `Authorization: Bearer <key>` (an `x-api-key` header is additionally
accepted on the Anthropic surface only). `/login modelarts` prompts for the key
and validates it zero-inference against `GET /v2/models` before saving (a bad
or wrong-region key is rejected at login, not later with an opaque 401).

## Models

Baseline per region (live listings 2026-11-26; ZH 模型列表 updated 2026-11-18).
Caps are **measured** by the cap oracle (absurd `max_tokens` → free 400 naming
the ceiling, 2026-11-26/27, both regions); windows for the 4 HK-listed models come
from the live listing (`context_length=1000000` — the vendor writes "1M" as
decimal 1000000; "128K" output caps are binary 131072). Prices are **CNY per 1M
tokens, P1 peak** from the ZH billing page (2026-11-23), converted to USD at the
house rate 6.7252 CNY/USD (2026-09-15, overridable) — peak, never the off-peak
discount, so a cost report cannot under-report. `cacheWrite: 0` (no separate
cache-write price is published; prefix caching is automatic).

| id | regions | context | max-out | input | thinking | ¥ in / cache / out (P1) |
|---|---|---|---|---|---|---|
| glm-5.2 | cn,hk | 1M | 131072 (measured) | text | effort `none..max` (measured enum), off→`none` | 8 / 8† / 28 |
| glm-5.3 | cn,hk | 1M | 131072 (measured) | text | **forced** — cannot be disabled (measured 400 on `disabled` and `none`) | 8 / 2 / 28 |
| deepseek-v4.1-flash | cn,hk | 1M | 393216 (measured) | text+image | effort `none..ultra,max` (measured enum), off→`none` | 2 / 0.2 / 8 |
| deepseek-v4.1-flash-1017 | cn,hk | 1M | 393216 (measured) | text+image | effort, off→`none` | 2 / 0.04 / 8 |
| glm.5.2-arkts-spark | cn | 198K‡ | 131072‡ | text | effort, off→`none` (family-guessed enum) | 9.6 / 2.4 / 33.6 |
| openpangu-2.0-flash | cn | 512K‡ | 131072‡ | text | chat-template toggle only — `reasoning_effort` measured **ignored** | 0.8 / 0.2 / 1.6 |
| openpangu-2.0-pro | cn | 512K‡ | 131072‡ | text | chat-template toggle | 0.8 / 0.8† / 3.2, ≥32K input tier 1.2 / 1.2 / 4.8 |
| openpangu-2.1-pro | cn | 512K‡ | 393216‡ | text | chat-template toggle | 0.8 / 0.016 / 3.2 |

† cache column unpublished/ambiguous in the source table — priced at the input
rate (conservative: a cache hit never reports more than a miss costs, and never
less than zero). ‡ documented (ZH docs), converted with the measured
128K=131072 / 384K=393216 mapping and the listing's decimal-K convention
(1M=1000000); not separately cap-probed (see "Not verified").

The **dotted** id `glm.5.2-arkts-spark` is the one chat accepts — the docs
spelling `glm-5.2-arkts-spark` gets `404 ModelArts.81009` (measured 2026-11-27).

Unknown ids discovered live are added additively with conservative defaults
(32K/4K, zero cost, no thinking claim) unless the family is known; HK listing
limit fields (`context_length`/`max_output_tokens`) win over the guess.

### Not registered (with reasons)

- `glm-5.1`, `deepseek-v4-flash` — decommissioned (stop-sale 2026-10-23, offline
  2026-11-16; vendor notice 2026-10-16).
- `kimi-k3.1-pro`, `glm-5.3-flash` — in the CN listing but chat-rejected
  `404 ModelArts.81009` (measured 2026-11-26). Listing ≠ callable.
- CN `/v1/models`-only non-chat ids (`pixverse/*`, `vidu/*`, `qwen-image*`,
  `qwen_image_edit*`, `bge-m3`, `bge-reranker-v2-m3`) — media/embedding models;
  `/openai/v1/embeddings` and `/openai/v1/completions` are `404 APIG.0101` on
  both hosts (measured 2026-11-26).
- router/pseudo/test ids (`glm-5.2-router`, `glm-5.3-router`, `glm-5.2-a3`,
  `glm-5.2-harmony`, `glm-5.3-test`, `kimi-k3-test-1009`, `kimi-k3-1019`,
  `kimi-k3.1-pro-highspeed`, `deepseek-v4.1-flash-qianfan/-bnt/-host`,
  `deepseek-v4-pro`) — unverified, kept out of the overlay by the exclusion
  predicate (`known = registered ∪ excluded`, alias-normalised).
- `qwen3-32b` — listed on CN, never probed; the overlay may add it as an
  unknown (conservative defaults, zero cost).

## Surfaces — three states (dated)

| surface | state | source |
|---|---|---|
| `POST /openai/v1/chat/completions` (registered, default) | **checked, used** — 200 bounded generations both regions 2026-11-26/27 | build-ledger B1-B6, plugin live run |
| `POST /v1/chat/completions`, `POST /v2/chat/completions` | **exists, deliberately not registered as separate adapters** — same wire dialect (cap-oracle rejections identical in shape), reachable via `HUAWEI_MODELARTS_SURFACE=v1|v2` | probe-log C_hk_v1/v2, C_cn_v2 2026-11-26 |
| `POST /anthropic/v1/messages` | **exists, deliberately not added** — same models, no new capability; pi's Anthropic adapter sends `x-api-key` (accepted here) but the surface adds a second error dialect and streaming shape for nothing new | probe-log D_*_ant, E_*_xapikey 2026-11-26 |
| `POST /openai/v1/responses` | **checked and absent** — `404 APIG.0101` on both hosts | build-ledger F_resp_* 2026-11-27 |
| `GET /v2/models` (discovery) | **checked, used** — 200 both regions; HK returns limit fields, CN only ids | probe-log A_*/R* 2026-11-26 |
| `GET /v1/models` | **exists, not used** — HK: 2-id subset, CN: 37 ids incl. non-chat; `/v2` is the documented listing | probe-log R1/R2 2026-11-26 |
| `/openai/v1/completions`, `/openai/v1/embeddings`, `messages/count_tokens`, billing/`/key` endpoints | **checked and absent** — `404 APIG.0101` both hosts | probe-log R3-R12 2026-11-26 |
| image/video generation, embeddings as pi modalities | **exists in the listing, not added** — non-chat surfaces, out of scope for a chat provider plugin | CN `/v1/models` 2026-11-26 |
| AK/SK or IAM auth for model calls | **not used** — model calls take the API key only (Token/IAM is console-only) | vendor docs api-maas-0005 |

## Thinking

Measured 2026-11-26/27 (bounded `max_tokens:8` probes + free enum rejections,
`research/providers/huawei-modelarts/raw/build-ledger.json`):

- Thinking is **on by default** on every model (`reasoning_content` without any
  flag).
- The OpenAI surface's effective off switch is
  `chat_template_kwargs: {thinking: false}` — `reasoning_tokens=0` on glm-5.2,
  deepseek-v4.1-flash (both regions) and openpangu-2.0-flash. The plugin's
  `before_provider_request` hook adds it exactly when pi sends
  `reasoning_effort: "none"` (the `off` level).
- `reasoning_effort` enums: glm-5.2 `[none..max]`; deepseek v4.1
  `[none,minimal,low,medium,high,xhigh,ultra,max]`; **glm-5.3 `[low,high,max]`
  and `none` is a 400** — glm-5.3 is a forced thinker, so its
  `thinkingLevelMap` is all-null: no thinking field is ever sent and the vendor
  default (on) applies. `off` is not representable for it.
- **openpangu ignores `reasoning_effort` entirely** (bogus value → 200 with
  reasoning; `none` → 176 reasoning tokens) — those models get
  `supportsReasoningEffort: false` and pi's `chat-template` thinkingFormat, which
  emits only `chat_template_kwargs.thinking`.
- `max_tokens` is **not a hard spend bound** where reasoning is excluded from
  the budget (HK glm-5.3: `max_tokens:8` → 222 completion tokens; CN counts
  reasoning inside). Known per-backend dialect; the cost ledger records actual
  usage.

## Errors

MaaS envelopes (`{"error":{"code":"ModelArts.81xxx",…}}`, route misses
`APIG.0101`) survive pi-ai's SDK flattening, so the vendor code is already in
pi's message and pi's own retry catalog classifies 4xx/429 correctly. The plugin
adds readability and action, keeping the original text appended (pi classifies
from the composed string — S33, asserted in tests):

- overflow wording → prefixed `context_length_exceeded:` so auto-compaction
  fires (**UNVERIFIED against a recorded MaaS body** — the oversized-prompt probe
  was deliberately not run because an accepted overshoot is billed in full;
  patterns are pi's generic ones plus CJK length phrasings);
- `81002`/`81003` → auth failure, naming the region-scoped-key gotcha, the
  key-doc URL, `/login modelarts` and `HUAWEI_MODELARTS_API_KEY`;
- `81004` → key accepted but no access to that model (per-key whitelist; measured
  for openpangu-2.1-pro / openpangu-2.0-pro / glm.5.2-arkts-spark with the CN key);
- `81009` → id not callable on this region/surface (listing ≠ callable);
- 429 (`81101`/`81111`/`81116`) → left alone, stays retryable (asserted).

A persistent help entry is appended in the TUI only (`ctx.hasUI`-gated, deduped)
so `pi -p` still prints the rewritten error on the last assistant message.

## Verification log

- **2026-11-27, offline**: `npm run typecheck` clean (pi 1.6.1, pi-ai 1.6.1 via
  `node scripts/link-pi.mjs`); `npm test` **162/162 pass** — includes the
  no-network preload, a wire-format audit driving pi's real adapter over every
  catalog model × every thinking level, negative-safety against pi's real
  `isRetryableAssistantError` / `isContextOverflow` on the recorded gateway
  bodies, and fake-pi entry tests.
- **2026-11-27, live (`node live/check.ts --env-file …/secret.env`), all PASS**:
  per region (hk KEY1 sha `66f7d432af9c`, cn KEY3 sha `374ae375fbd0`): listing
  200 with all catalog ids present; garbage bearer → 401 81003; cap oracle
  re-verified for the 4 measured models (400 naming the catalog ceiling); bounded
  streaming turn through pi's real adapter (`max_tokens:8`, wire asserted:
  `max_tokens`, `store:false`, `stream_options`, no cache keys); thinking off
  end-to-end (`reasoning_effort:"none"` + `chat_template_kwargs.thinking:false`
  on the wire, `reasoning=0` in parsed usage); bad key through the adapter →
  81003, rewritten, non-retryable. Ledger: 18 rows appended to
  `research/providers/huawei-modelarts/raw/build-ledger.json`.
- **2026-11-27, real pi 1.6.1**: `pi install <path>` into a clean HOME;
  `pi --list-models` shows 4 ids (hk) / 8 ids (cn) with the right windows, caps
  and thinking/image flags; `pi -p --model modelarts/glm-5.2 --thinking off` →
  `OK` on hk and `pi -p --model modelarts/deepseek-v4.1-flash --thinking off` →
  `OK` on cn; a dead key and a wrong-region key in print mode print the readable
  rewritten auth error (exit path verified).

## Spend

- Reported by the provider: **$0** — MaaS returns no in-band cost figure (no
  cost field in the body, no cost/quota header on any response, and no
  balance/`/key` endpoint exists — all `404 APIG.0101`).
- Derived from documented list prices: the bounded build/live generations
  (`max_tokens:8` requested, ~20 calls total across 2026-11-26 research + the
  2026-11-27 build probes) cost on the order of **¥0.01 (≈$0.002)**; every
  accepted call is itemized with usage in `raw/build-ledger.json` (research
  pass) and the plugin live run. All cap/listing/auth probes were rejections —
  free by construction.

## Not verified (what a live key should still check)

- Context-window **overflow wording** (the compaction rewrite is pattern-based,
  no recorded body) — one deliberately oversized prompt, rejected, would settle
  it; overshoot ~10× the window so rejection is near-certain.
- Per-id behaviour of the CN-only catalog entries with an entitled key
  (`glm.5.2-arkts-spark`, `openpangu-2.0-pro/2.1-pro` — the CN key used here gets
  `403 ModelArts.81004` on them) and of overlay candidates like `qwen3-32b`.
- HK applicability of the ZH CNY price table (the EN USD table is not
  FX-consistent with it and was deliberately not used).
- Image input on `deepseek-v4.1-flash*` (docs claim image understanding; not
  probed — would need a control image, bounded).
- Cache-hit accounting end-to-end (prefix cache is automatic, TTL undisclosed;
  `promptCache` is intentionally left undefined so pi never sends billed
  cache-warming requests).
- KEY2 (`992cfefe51fe`) is dead on both hosts (401, byte-identical to garbage);
  a third region cannot be excluded (no host to probe).

## Dev

```bash
node scripts/link-pi.mjs     # symlink pi's own packages (machine-specific, gitignored)
npm run typecheck            # tsc -p tsconfig.json against pi 1.6.1 types
npm test                     # offline suite, no-network preload included
npm run live -- --env-file /path/to/secret.env   # live harness, ledgered
```

`secret.env` and `*.env` are gitignored from the first commit; `node_modules/`
symlinks are machine-specific and never committed (recipe in `tsconfig.json`
header). No secrets in tree or history: keys appear only as sha256/12
fingerprints in the ledgers.
