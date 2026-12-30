import {
  clearToken,
  defaultTokenStorage,
  loadPersistedToken,
  saveToken,
  tokenIsRemembered,
  withAuthHeaders,
} from "./tokenStore.ts";
import type { TokenStorageEnv } from "./tokenStore.ts";

export interface ApiClientOptions {
  fetchImpl?: typeof fetch;
  storage?: TokenStorageEnv;
  onUnauthorized?: () => void;
}

export interface ApiClient {
  getToken(): string;
  isRemembered(): boolean;
  setToken(token: string, remember?: boolean): void;
  forgetToken(): void;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const storage = options.storage ?? defaultTokenStorage();
  const fetchImpl = options.fetchImpl ?? fetch;
  let token = loadPersistedToken(storage);
  return {
    getToken: () => token,
    isRemembered: () => tokenIsRemembered(storage),
    setToken(tokenValue: string, remember = false) {
      token = tokenValue;
      saveToken(tokenValue, remember, storage);
    },
    forgetToken() {
      token = "";
      clearToken(storage);
    },
    async fetch(url: string, init?: RequestInit): Promise<Response> {
      const headers = withAuthHeaders(token, init?.headers);
      const response = await fetchImpl(url, { ...init, headers });
      if (response.status === 401) options.onUnauthorized?.();
      return response;
    },
  };
}

export const apiClient = createApiClient({
  onUnauthorized: () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("charterfold-unauthorized"));
    }
  },
});

export function getApiToken(): string {
  return apiClient.getToken();
}

export function tokenIsRememberedOnDevice(): boolean {
  return apiClient.isRemembered();
}

export function setApiToken(token: string, remember = false): void {
  apiClient.setToken(token, remember);
}

export function forgetApiToken(): void {
  apiClient.forgetToken();
}

export function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  return apiClient.fetch(url, init);
}
