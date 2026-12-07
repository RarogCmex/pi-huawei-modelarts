/**
 * Offline-suite guard and loader alias.
 *
 * Loaded as a preload (`node --test --import ./test/no-network.ts`) so the whole
 * `node --test` run:
 *
 *  1. has `globalThis.fetch` replaced with a throwing stub — a test that
 *     accidentally dials the real ModelArts gateway fails loudly instead of
 *     spending the user's money, making "offline tests" a property of the suite
 *     rather than a claim about it;
 *  2. resolves the bare "@earendil-works/pi-ai" specifier to pi-ai's `compat`
 *     entrypoint, exactly as pi's extension loader does. Plain Node resolves it
 *     to `dist/index`, which does not export `openAICompletionsApi`, so without
 *     this mirror `index.ts` (the one pi-runtime-coupled file) could not be
 *     imported by the entry test.
 */

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-ai") {
      return next("@earendil-works/pi-ai/compat", context);
    }
    return next(specifier, context);
  },
});

const blocked = (): never => {
  throw new Error("network blocked: the offline test suite must not dial out");
};

globalThis.fetch = blocked as unknown as typeof fetch;

// Ambient-switch isolation. The provider must honour HUAWEI_MODELARTS_BASE_URL / _REGION / _SURFACE / _CNY_PER_USD / _TRANSPORT_RETRY* at
// runtime — that is its override/switch contract — so the default arguments of
// the resolvers keep reading process.env. The consequence is that a developer
// who exports one of them cannot run the suite: the assertions on the default
// endpoint, surface or FX rate then fail for a correct plugin. Cleared before
// any source module is imported. Keep in sync with the *_ENV_VAR constants in
// the source; spelled out because a preload must not import the tree it is
// isolating. Tests that need a switch pass it explicitly.
for (const name of ["HUAWEI_MODELARTS_BASE_URL", "HUAWEI_MODELARTS_REGION", "HUAWEI_MODELARTS_SURFACE", "HUAWEI_MODELARTS_CNY_PER_USD", "HUAWEI_MODELARTS_TRANSPORT_RETRY", "HUAWEI_MODELARTS_TRANSPORT_RETRY_DEBUG"]) {
  delete process.env[name];
}
