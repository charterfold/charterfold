import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiClient } from "../src/api.ts";
import {
  clearToken,
  loadPersistedToken,
  saveToken,
  tokenIsRemembered,
  withAuthHeaders,
} from "../src/tokenStore.ts";
import type { TokenStorageLike, TokenStorageEnv } from "../src/tokenStore.ts";

class MemoryStorage implements TokenStorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.has(key) ? (this.values.get(key) ?? null) : null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function makeEnv(): TokenStorageEnv {
  return { local: new MemoryStorage(), session: new MemoryStorage() };
}

test("remembered tokens persist in local storage and session tokens stay tab-scoped", () => {
  const env = makeEnv();
  saveToken("device-token", true, env);
  assert.equal(env.local?.getItem("charterfold-token"), "device-token");
  assert.equal(env.local?.getItem("charterfold-token-remember"), "1");
  assert.equal(env.session?.getItem("charterfold-token"), null);
  assert.equal(loadPersistedToken(env), "device-token");
  assert.equal(tokenIsRemembered(env), true);

  saveToken("tab-token", false, env);
  assert.equal(env.local?.getItem("charterfold-token"), null);
  assert.equal(env.local?.getItem("charterfold-token-remember"), null);
  assert.equal(env.session?.getItem("charterfold-token"), "tab-token");
  assert.equal(loadPersistedToken(env), "tab-token");
  assert.equal(tokenIsRemembered(env), false);

  // Local store wins if a legacy token ended up in both.
  env.local?.setItem("charterfold-token", "local-wins");
  assert.equal(loadPersistedToken(env), "local-wins");
  assert.equal(tokenIsRemembered(env), true);

  clearToken(env);
  assert.equal(loadPersistedToken(env), "");
  assert.equal(env.local?.getItem("charterfold-token"), null);
  assert.equal(env.local?.getItem("charterfold-token-remember"), null);
  assert.equal(env.session?.getItem("charterfold-token"), null);
});

test("api client attaches bearer tokens, clears on forget, and raises 401 prompt callback", async () => {
  const env = makeEnv();
  const requests: Array<{ url: string; authorization: string | null }> = [];
  let unauthorized = 0;
  let nextStatus = 200;
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), authorization: headers.get("Authorization") });
    return new Response(JSON.stringify({ ok: nextStatus === 200 }), {
      status: nextStatus,
      headers: { "content-type": "application/json" },
    });
  };
  const client = createApiClient({
    storage: env,
    fetchImpl,
    onUnauthorized: () => {
      unauthorized += 1;
    },
  });
  assert.equal(client.getToken(), "");
  client.setToken("persisted-token", true);
  assert.equal(client.isRemembered(), true);
  await client.fetch("/api/fold");
  assert.equal(requests[0].authorization, "Bearer persisted-token");
  assert.equal(unauthorized, 0);

  // A fresh client over the same browser storage keeps the remembered token.
  const reloaded = createApiClient({ storage: env, fetchImpl });
  assert.equal(reloaded.getToken(), "persisted-token");
  await reloaded.fetch("/api/fold");
  assert.equal(requests[1].authorization, "Bearer persisted-token");

  // A 401 triggers the token-prompt callback; forgetting clears both stores.
  nextStatus = 401;
  await client.fetch("/api/fold");
  assert.equal(unauthorized, 1);
  client.forgetToken();
  assert.equal(client.getToken(), "");
  nextStatus = 200;
  await client.fetch("/api/fold");
  assert.equal(requests[3].authorization, null);
  assert.equal(loadPersistedToken(env), "");

  // Tab-scoped tokens work in memory without being remembered on the device.
  client.setToken("session-token", false);
  assert.equal(client.isRemembered(), false);
  await client.fetch("/api/fold");
  assert.equal(requests[4].authorization, "Bearer session-token");

  assert.equal(withAuthHeaders("abc", { "X-Test": "1" }).get("Authorization"), "Bearer abc");
  assert.equal(withAuthHeaders("", { "X-Test": "1" }).has("Authorization"), false);
});
