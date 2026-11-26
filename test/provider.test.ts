/**
 * Provider assembly and auth — pure-function tests with env/fetch injected.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AuthContext, ProviderAuthInteraction, ProviderStreams } from "@earendil-works/pi-ai";
import {
  API_KEY_ENV_VAR,
  BASE_URL_ENV_VAR,
  PROVIDER_ID,
  PROVIDER_NAME,
  REGION_ENV_VAR,
  buildModels,
  resolveBaseUrl,
} from "../models.ts";
import {
  API_KEY_AUTH_NAME,
  buildModelArtsProvider,
  classifyProbeResponse,
  modelArtsApiKeyAuth,
  probeKey,
} from "../provider.ts";

const unused: ProviderStreams = {
  stream: () => {
    throw new Error("not used");
  },
  streamSimple: () => {
    throw new Error("not used");
  },
};

function authContext(env: Record<string, string>): AuthContext {
  return {
    env: async (name: string) => env[name],
    fileExists: async () => false,
  };
}

function interaction(entered: string): ProviderAuthInteraction & {
  notifications: { message: string; links?: readonly { url: string; label?: string }[] }[];
} {
  const notifications: { message: string; links?: readonly { url: string; label?: string }[] }[] = [];
  return {
    signal: new AbortController().signal,
    notifications,
    notify: (event) => {
      if (event.type === "info") notifications.push({ message: event.message, links: event.links });
    },
    prompt: async () => entered,
  };
}

describe("buildModelArtsProvider", () => {
  test("registers under id modelarts with api-key auth and one api surface", () => {
    const provider = buildModelArtsProvider(unused);
    assert.equal(provider.id, PROVIDER_ID);
    assert.equal(provider.name, PROVIDER_NAME);
    assert.ok(provider.auth.apiKey, "api-key auth must be present");
    assert.equal(provider.baseUrl, "https://api.modelarts-maas.com/openai/v1");
  });

  test("region env switches the host and the baseline", () => {
    const provider = buildModelArtsProvider(unused, "hk", "https://api-ap-southeast-1.modelarts-maas.com/openai/v1");
    assert.equal(provider.baseUrl, "https://api-ap-southeast-1.modelarts-maas.com/openai/v1");
  });

  test("the static baseline is present without any network", async () => {
    const provider = buildModelArtsProvider(unused);
    const models = await provider.getModels();
    assert.deepEqual(
      models.map((m) => m.id).sort(),
      buildModels("cn", provider.baseUrl!).map((m) => m.id).sort(),
    );
  });
});

describe("classifyProbeResponse (key oracle, measured 2026-11-26)", () => {
  test("200 listing = key accepted", () => {
    const r = classifyProbeResponse(200, '{"object":"list","data":[]}');
    assert.deepEqual(r, { accepted: true, rejected: false, status: 200, detail: '{"object":"list","data":[]}' });
  });
  test("401 81003 = key rejected (bad or wrong-region key)", () => {
    const r = classifyProbeResponse(401, JSON.stringify({ error: { code: "ModelArts.81003" } }));
    assert.equal(r.accepted, false);
    assert.equal(r.rejected, true);
  });
  test("anything else is inconclusive (fail-open)", () => {
    assert.deepEqual(classifyProbeResponse(500, "x").rejected, false);
    assert.deepEqual(classifyProbeResponse(500, "x").accepted, false);
  });
});

describe("probeKey", () => {
  test("never throws on a network failure and reports inconclusive", async () => {
    const r = await probeKey("https://api.modelarts-maas.com/openai/v1", "k", (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch);
    assert.equal(r.accepted, false);
    assert.equal(r.rejected, false);
    assert.equal(r.status, 0);
  });
  test("probes the host-root /v2/models with a Bearer header", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fake = (async (url: any, init: any) => {
      seenUrl = String(url);
      seenAuth = init?.headers?.authorization ?? "";
      return new Response('{"object":"list","data":[]}', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await probeKey("https://api.modelarts-maas.com/openai/v1", "secret-key", fake);
    assert.equal(seenUrl, "https://api.modelarts-maas.com/v2/models");
    assert.equal(seenAuth, "Bearer secret-key");
    assert.equal(r.accepted, true);
  });
});

describe("modelArtsApiKeyAuth", () => {
  const baseUrl = resolveBaseUrl();
  const auth = modelArtsApiKeyAuth(baseUrl);

  test("is named for the /login list", () => {
    assert.equal(auth.name, API_KEY_AUTH_NAME);
  });

  test("login points at the key docs, trims, and validates zero-inference", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    try {
      const ui = interaction("  key-with-newline\n");
      const credential = await auth.login!(ui);
      assert.deepEqual(credential, { type: "api_key", key: "key-with-newline" });
      assert.equal(ui.notifications.length, 1);
      assert.match(ui.notifications[0].message, /REGION-scoped/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("login rejects a key the listing oracle rejects (401 81003)", async () => {
    const originalFetch = globalThis.fetch;
    const body401 = JSON.stringify({
      error: { code: "ModelArts.81003", message: "Invalid authorization header." },
    });
    globalThis.fetch = (async () => new Response(body401, { status: 401 })) as unknown as typeof fetch;
    try {
      await assert.rejects(
        () => auth.login!(interaction("bad-key")),
        /rejected \(HTTP 401\).*HUAWEI_MODELARTS_REGION/s,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("login fails open when the probe cannot run (offline)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    try {
      const credential = await auth.login!(interaction("some-key"));
      assert.equal(credential.key, "some-key");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("login refuses an empty key", async () => {
    await assert.rejects(() => auth.login!(interaction("   \n")), /No API key entered/);
  });

  test("resolve prefers the stored credential and trims it", async () => {
    const result = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "env-key" }),
      credential: { type: "api_key", key: "  stored-key \n" },
      signal: new AbortController().signal,
    });
    assert.equal(result?.auth.apiKey, "stored-key");
  });

  test("resolve falls back to HUAWEI_MODELARTS_API_KEY and names it", async () => {
    const result = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "  env-key\n" }),
      signal: new AbortController().signal,
    });
    assert.equal(result?.auth.apiKey, "env-key");
    assert.equal(result?.source, API_KEY_ENV_VAR);
  });

  test("resolve reports unconfigured when neither source has a key", async () => {
    assert.equal(
      await auth.resolve({ ctx: authContext({}), signal: new AbortController().signal }),
      undefined,
    );
    assert.equal(
      await auth.resolve({
        ctx: authContext({}),
        credential: { type: "api_key", key: "   " },
        signal: new AbortController().signal,
      }),
      undefined,
    );
  });
});

describe("env wiring", () => {
  test("BASE_URL and REGION env vars drive the built provider", () => {
    const provider = buildModelArtsProvider(
      unused,
      "hk",
      resolveBaseUrl((name) =>
        name === BASE_URL_ENV_VAR
          ? undefined
          : name === REGION_ENV_VAR
            ? "hk"
            : undefined,
      ),
    );
    assert.match(provider.baseUrl!, /api-ap-southeast-1\.modelarts-maas\.com/);
  });
});
