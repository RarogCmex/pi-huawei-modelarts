/**
 * Huawei ModelArts MaaS provider for pi.
 *
 * Registers `modelarts` as a first-class pi-ai provider over ONE region per
 * process: CN Guiyang (https://api.modelarts-maas.com) or HK
 * (https://api-ap-southeast-1.modelarts-maas.com), selected with
 * HUAWEI_MODELARTS_REGION=cn|hk (default cn) or wholesale with
 * HUAWEI_MODELARTS_BASE_URL. Keys are region-scoped — a HK key is 401 on the
 * CN host and vice versa (measured 2026-11-26) — so one key per region. Auth is
 * `Authorization: Bearer <key>` via HUAWEI_MODELARTS_API_KEY or `/login`.
 *
 * Wired here:
 *   - message_end: ModelArts-envelope error rewrites (overflow → compaction
 *     marker, 81002/81003 auth, 81004 no-access, 81009 invalid model), all
 *     guarded to this provider's messages and all keeping the original text.
 *   - turn_end: persistent help entry in the TUI only (the ctx.hasUI gate is
 *     load-bearing — an entry after an errored assistant message makes `pi -p`
 *     print nothing).
 *   - before_provider_request: adds `chat_template_kwargs.thinking:false` when
 *     pi sends `reasoning_effort:"none"` (the off level) — the measured off
 *     switch on the OpenAI surface. Never fires for openpangu (pi's
 *     chat-template format emits the toggle itself) or glm-5.3 (forced
 *     thinker, no reasoning_effort is ever sent).
 *   - session_start: warns when HUAWEI_MODELARTS_REGION/SURFACE hold an
 *     unrecognized value (there is no notify at registration — pitfalls P52).
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees. This is
// the only pi-runtime-only import in the package; everything else lives in
// modules plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  REGION_ENV_VAR,
  SURFACE_ENV_VAR,
  PROVIDER_ID,
  resolveRegion,
  resolveSurface,
} from "./models.ts";
import { rewriteErrorMessage, shouldRewrite, syncThinkingToggle } from "./errors.ts";
import { buildModelArtsProvider } from "./provider.ts";

export default function (pi: ExtensionAPI) {
  pi.on("message_end", (event) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") return;
    // Guard on the MESSAGE's own provider, not ctx.model — the context model
    // can be stale or belong to another provider.
    if (message.provider !== PROVIDER_ID) return;
    const rewritten = rewriteErrorMessage(message.errorMessage ?? "");
    if (!rewritten) return;
    return { message: { ...message, errorMessage: rewritten } };
  });

  // Persistent help in the TUI only; deduped via customType so re-emits do not
  // stack. Print mode keeps only the rewritten error bubble (pi -p reads the
  // last message and requires role === "assistant").
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const msg = event.message as unknown as {
      role: string;
      stopReason?: string;
      provider?: string;
      errorMessage?: string;
    };
    if (!shouldRewrite(msg)) return;
    const customType = "modelarts-error-help";
    if (event.entries.some((e) => (e as { customType?: string }).customType === customType)) return;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType,
          content:
            `ModelArts MaaS: see the error above. Keys are region-scoped — check ` +
            `\`${REGION_ENV_VAR}=cn|hk\` matches the key's region, then \`/login ${PROVIDER_ID}\` ` +
            `or set HUAWEI_MODELARTS_API_KEY. Key management: ` +
            `https://support.huaweicloud.com/intl/en-us/api-maas/CreateApiKeV2.html`,
          display: true,
        },
      ],
    };
  });

  // The thinking-toggle sync (see errors.ts). Guarded twice: the context
  // provider when pi supplies it, and the payload's own model id otherwise
  // (background requests can have ctx.model undefined).
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx?.model?.provider !== undefined && ctx.model.provider !== PROVIDER_ID) return undefined;
    const payload = event.payload as Record<string, any> | undefined;
    if (!payload || typeof payload !== "object") return undefined;
    if (typeof payload.model !== "string" || !payload.model) return undefined;
    return syncThinkingToggle(payload) ?? undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    const region = resolveRegion();
    if (!region.recognized) {
      ctx.ui.notify(
        `⚠ ${REGION_ENV_VAR}=${JSON.stringify(region.requested)} is not "cn"|"hk" — ` +
          `falling back to region "cn" (${PROVIDER_ID}).`,
        "info",
      );
    }
    const surface = resolveSurface();
    if (!surface.recognized) {
      ctx.ui.notify(
        `⚠ ${SURFACE_ENV_VAR}=${JSON.stringify(surface.requested)} is not "openai"|"v1"|"v2" — ` +
          `falling back to the /openai/v1 surface (${PROVIDER_ID}).`,
        "info",
      );
    }
  });

  pi.registerProvider(buildModelArtsProvider(openAICompletionsApi()));
}
