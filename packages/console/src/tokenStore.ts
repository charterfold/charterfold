export interface TokenStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TokenStorageEnv {
  local?: TokenStorageLike;
  session?: TokenStorageLike;
}

export const TOKEN_STORAGE_KEY = "charterfold-token";
export const TOKEN_REMEMBER_KEY = "charterfold-token-remember";

export function defaultTokenStorage(): TokenStorageEnv {
  if (typeof window === "undefined") return {};
  const env: TokenStorageEnv = {};
  try {
    if (window.localStorage) env.local = window.localStorage;
  } catch {
    // localStorage may be blocked (private browsing); fall back to memory only.
  }
  try {
    if (window.sessionStorage) env.session = window.sessionStorage;
  } catch {
    // sessionStorage may be blocked; fall back to memory only.
  }
  return env;
}

function read(storage: TokenStorageLike | undefined, key: string): string | null {
  if (storage === undefined) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage: TokenStorageLike | undefined, key: string, value: string): void {
  if (storage === undefined) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Storage may be unavailable in private browsing; keep the in-memory token.
  }
}

function remove(storage: TokenStorageLike | undefined, key: string): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage failures; the in-memory token is still cleared.
  }
}

/** Load a persisted token, preferring the per-profile local store over the tab session. */
export function loadPersistedToken(env: TokenStorageEnv = defaultTokenStorage()): string {
  const local = read(env.local, TOKEN_STORAGE_KEY);
  if (local !== null && local !== "") return local;
  const session = read(env.session, TOKEN_STORAGE_KEY);
  return session ?? "";
}

/** True when the token is stored in the per-profile local store (remembered on this device). */
export function tokenIsRemembered(env: TokenStorageEnv = defaultTokenStorage()): boolean {
  const local = read(env.local, TOKEN_STORAGE_KEY);
  return local !== null && local !== "";
}

/**
 * Save or clear the console bearer token.
 * - remember=true persists per browser profile in localStorage.
 * - remember=false keeps the token in sessionStorage for this tab/session only.
 * - token="" clears both stores.
 */
export function saveToken(
  token: string,
  remember: boolean,
  env: TokenStorageEnv = defaultTokenStorage(),
): void {
  if (token === "") {
    clearToken(env);
    return;
  }
  if (remember) {
    remove(env.session, TOKEN_STORAGE_KEY);
    write(env.local, TOKEN_STORAGE_KEY, token);
    write(env.local, TOKEN_REMEMBER_KEY, "1");
  } else {
    remove(env.local, TOKEN_STORAGE_KEY);
    remove(env.local, TOKEN_REMEMBER_KEY);
    write(env.session, TOKEN_STORAGE_KEY, token);
  }
}

export function clearToken(env: TokenStorageEnv = defaultTokenStorage()): void {
  remove(env.local, TOKEN_STORAGE_KEY);
  remove(env.local, TOKEN_REMEMBER_KEY);
  remove(env.session, TOKEN_STORAGE_KEY);
}

/** Build fetch headers with the bearer token attached without mutating caller headers. */
export function withAuthHeaders(token: string, headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  if (token !== "") result.set("Authorization", `Bearer ${token}`);
  return result;
}
