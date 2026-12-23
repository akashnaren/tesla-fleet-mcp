import { OAuthClient } from "./auth/oauth.js";
import { FileTokenStore, MemoryTokenStore, type TokenStore } from "./auth/token-store.js";
import { loadConfig } from "./config.js";
import { TeslaClient } from "./tesla/client.js";
import { TeslaHttp } from "./tesla/http.js";
import type { AppConfig } from "./types.js";

export interface Runtime {
  config: AppConfig;
  oauth: OAuthClient;
  client: TeslaClient;
  store: TokenStore;
}

export function createRuntime(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Runtime {
  const config = loadConfig(env);
  const store: TokenStore = config.tokensFile
    ? new FileTokenStore(config.tokensFile)
    : new MemoryTokenStore(
        config.refreshToken
          ? {
              access_token: "",
              refresh_token: config.refreshToken,
              expires_at: 0,
              token_type: "Bearer",
            }
          : undefined,
      );
  const oauth = new OAuthClient(config, store, fetchImpl);
  const http = new TeslaHttp(
    fetchImpl,
    {
      ...(config.proxyCaFile ? { caFile: config.proxyCaFile } : {}),
      insecure: config.proxyInsecure,
    },
    config.httpTimeoutMs,
  );
  const client = new TeslaClient(config, oauth, http);
  return { config, oauth, client, store };
}
