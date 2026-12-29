import { fetchWithTimeout } from "../http-timeout.js";
import { AUTHORIZE_URL } from "../regions.js";
import { redactText } from "../redact.js";
import { AppError, type AppConfig, type TokenSet } from "../types.js";
import { isAccessTokenFresh, type TokenStore } from "./token-store.js";
import { withTokenRefreshLock } from "./token-refresh-lock.js";

export const DEFAULT_SCOPE_LIST = [
  "openid",
  "offline_access",
  "user_data",
  "vehicle_device_data",
  "vehicle_location",
  "vehicle_cmds",
  "vehicle_charging_cmds",
  "energy_device_data",
  "energy_cmds",
] as const;

export const DEFAULT_SCOPES = DEFAULT_SCOPE_LIST.join(" ");

export function buildAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes ?? DEFAULT_SCOPES);
  url.searchParams.set("state", input.state);
  url.searchParams.set("prompt_missing_scopes", "true");
  return url.toString();
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export interface OAuthRefreshHealth {
  last_refresh_at: string | null;
  last_error: string | null;
  expiry_headroom_ms: number | null;
}

const PROACTIVE_REFRESH_HEADROOM_MS = 5 * 60_000;
const PARTNER_TOKEN_SKEW_MS = 60_000;

export class OAuthClient {
  private cached: TokenSet | undefined;
  private partnerCached: TokenSet | undefined;
  private partnerInflight: Promise<string> | undefined;
  private refreshLock: Promise<void> = Promise.resolve();
  private inflightRefresh: Promise<TokenSet> | undefined;
  private lastRefreshAt: string | null = null;
  private lastRefreshError: string | null = null;
  private backgroundTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly config: AppConfig,
    private readonly store: TokenStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  authorizeUrl(redirectUri: string, state: string, scopes = DEFAULT_SCOPES): string {
    if (!this.config.clientId) {
      throw new AppError("missing_client_id", "TESLA_CLIENT_ID is required to start OAuth.");
    }
    return buildAuthorizeUrl({
      clientId: this.config.clientId,
      redirectUri,
      state,
      scopes,
    });
  }

  pairingUrl(domain: string): string {
    return `https://www.tesla.com/_ak/${domain}`;
  }

  async exchangeAuthorizationCode(code: string, redirectUri: string): Promise<TokenSet> {
    if (!this.config.clientId || !this.config.clientSecret) {
      throw new AppError(
        "missing_oauth_client",
        "TESLA_CLIENT_ID and TESLA_CLIENT_SECRET are required to exchange an authorization code.",
      );
    }
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code,
      audience: this.config.fleetApiBase,
      redirect_uri: redirectUri,
    });
    const tokens = await this.withFileRefreshLock(() => this.requestToken(body));
    await this.withFileRefreshLock(() => this.persist(tokens));
    return tokens;
  }

  async getAccessToken(): Promise<string> {
    const current = await this.currentTokens();
    if (current && isAccessTokenFresh(current)) {
      this.maybeProactiveRefresh(current);
      return current.access_token;
    }
    const refreshed = await this.refresh();
    return refreshed.access_token;
  }

  startBackgroundRefresh(): void {
    if (this.backgroundTimer) {
      return;
    }
    this.backgroundTimer = setInterval(() => {
      void this.refreshIfExpiringSoon();
    }, 30_000);
    this.backgroundTimer.unref();
    void this.refreshIfExpiringSoon();
  }

  stopBackgroundRefresh(): void {
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = undefined;
    }
  }

  private maybeProactiveRefresh(tokens: TokenSet): void {
    if (tokens.expires_at - Date.now() <= PROACTIVE_REFRESH_HEADROOM_MS) {
      void this.refresh({ force: true }).catch(() => undefined);
    }
  }

  private async refreshIfExpiringSoon(): Promise<void> {
    try {
      const current = await this.currentTokens();
      if (!current?.refresh_token && !this.config.refreshToken) {
        return;
      }
      if (current && isAccessTokenFresh(current, PROACTIVE_REFRESH_HEADROOM_MS)) {
        return;
      }
      await this.refresh({ force: true });
    } catch {
      // Background refresh must never crash the server; the next command retries.
    }
  }

  refreshHealth(): OAuthRefreshHealth {
    const expiresAt = this.cached?.expires_at;
    return {
      last_refresh_at: this.lastRefreshAt,
      last_error: this.lastRefreshError,
      expiry_headroom_ms:
        typeof expiresAt === "number" && Number.isFinite(expiresAt) ? Math.max(0, expiresAt - Date.now()) : null,
    };
  }

  async refresh(options: { force?: boolean } = {}): Promise<TokenSet> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }
    const run = this.withRefreshLock(async () => {
      return this.withFileRefreshLock(async () => {
        const current = await this.reloadTokensFromStore();
        if (!options.force && current && isAccessTokenFresh(current)) {
          return current;
        }
        if (options.force && current && isAccessTokenFresh(current, PROACTIVE_REFRESH_HEADROOM_MS)) {
          return current;
        }
        return this.refreshOnce();
      });
    }).finally(() => {
      this.inflightRefresh = undefined;
    });
    this.inflightRefresh = run;
    return run;
  }

  async refreshAfterUnauthorized(failedAccessToken: string): Promise<string> {
    const tokens = await this.withRefreshLock(async () => {
      return this.withFileRefreshLock(async () => {
        const current = await this.reloadTokensFromStore();
        if (current?.access_token && current.access_token !== failedAccessToken) {
          return current;
        }
        return this.refreshOnce();
      });
    });
    return tokens.access_token;
  }

  async waitForIdle(): Promise<void> {
    await this.refreshLock;
  }

  async currentTokens(): Promise<TokenSet | undefined> {
    if (this.cached) {
      return this.cached;
    }
    const stored = await this.store.load();
    if (this.cached) {
      return this.cached;
    }
    if (stored) {
      this.cached = stored;
      return stored;
    }
    if (this.config.refreshToken) {
      this.cached = {
        access_token: "",
        refresh_token: this.config.refreshToken,
        expires_at: 0,
        token_type: "Bearer",
      };
      return this.cached;
    }
    return undefined;
  }

  async partnerToken(): Promise<string> {
    if (this.partnerCached && this.partnerCached.expires_at - PARTNER_TOKEN_SKEW_MS > Date.now()) {
      return this.partnerCached.access_token;
    }
    if (this.partnerInflight) {
      return this.partnerInflight;
    }
    const run = this.fetchPartnerToken().finally(() => {
      if (this.partnerInflight === run) {
        this.partnerInflight = undefined;
      }
    });
    this.partnerInflight = run;
    return run;
  }

  private async fetchPartnerToken(): Promise<string> {
    if (!this.config.clientId || !this.config.clientSecret) {
      throw new AppError(
        "missing_oauth_client",
        "TESLA_CLIENT_ID and TESLA_CLIENT_SECRET are required for partner endpoints.",
      );
    }
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      audience: this.config.fleetApiBase,
      scope: "openid vehicle_device_data vehicle_cmds vehicle_charging_cmds vehicle_specs",
    });
    const tokens = await this.requestToken(body, false);
    this.partnerCached = tokens;
    return tokens.access_token;
  }

  private async withFileRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.config.tokensFile) {
      return fn();
    }
    return withTokenRefreshLock(this.config.tokensFile, fn);
  }

  private async reloadTokensFromStore(): Promise<TokenSet | undefined> {
    this.cached = undefined;
    return this.currentTokens();
  }

  private async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.refreshLock;
    this.refreshLock = previous.then(() => next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async refreshOnce(): Promise<TokenSet> {
    if (!this.config.clientId) {
      throw new AppError("missing_client_id", "TESLA_CLIENT_ID is required to refresh tokens.");
    }
    const current = await this.currentTokens();
    const refreshToken = current?.refresh_token || this.config.refreshToken;
    if (!refreshToken) {
      throw new AppError(
        "missing_refresh_token",
        "No refresh token available. Set TESLA_REFRESH_TOKEN or TESLA_TOKENS_FILE, or run the auth helper CLI.",
      );
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.config.clientId,
      refresh_token: refreshToken,
    });
    try {
      const tokens = await this.requestToken(body);
      if (!tokens.refresh_token) {
        tokens.refresh_token = refreshToken;
      }
      await this.persist(tokens);
      this.lastRefreshAt = new Date().toISOString();
      this.lastRefreshError = null;
      return tokens;
    } catch (error) {
      try {
        const recovered = await this.recoverRotatedTokens(refreshToken, error);
        if (recovered) {
          return recovered;
        }
      } catch (recoverError) {
        this.lastRefreshError = redactText(
          recoverError instanceof Error ? recoverError.message : "token refresh failed",
        );
        throw recoverError;
      }
      this.lastRefreshError = redactText(error instanceof Error ? error.message : "token refresh failed");
      throw error;
    }
  }

  private async recoverRotatedTokens(usedRefreshToken: string, error: unknown): Promise<TokenSet | undefined> {
    if (!isInvalidGrant(error)) {
      return undefined;
    }
    const reloaded = await this.reloadTokensFromStore();
    if (!reloaded?.refresh_token || reloaded.refresh_token === usedRefreshToken) {
      return undefined;
    }
    if (reloaded.access_token && isAccessTokenFresh(reloaded)) {
      this.lastRefreshAt = new Date().toISOString();
      this.lastRefreshError = null;
      return reloaded;
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.config.clientId ?? "",
      refresh_token: reloaded.refresh_token,
    });
    const tokens = await this.requestToken(body);
    if (!tokens.refresh_token) {
      tokens.refresh_token = reloaded.refresh_token;
    }
    await this.persist(tokens);
    this.lastRefreshAt = new Date().toISOString();
    this.lastRefreshError = null;
    return tokens;
  }

  private async persist(tokens: TokenSet): Promise<void> {
    try {
      await this.store.save(tokens);
      this.cached = tokens;
    } catch (error) {
      // Tesla already rotated the refresh token; keep it in memory even if disk write failed.
      this.cached = tokens;
      throw error;
    }
  }

  private async requestToken(body: URLSearchParams, requireRefresh = true): Promise<TokenSet> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.config.authBase}/oauth2/v3/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      this.config.httpTimeoutMs,
      "oauth_timeout",
      "Tesla OAuth request timed out.",
    );
    const payload = (await response.json().catch(() => ({}))) as TokenResponse;
    if (!response.ok || !payload.access_token) {
      throw new AppError(
        "oauth_token_failed",
        redactText(
          [payload.error, payload.error_description].filter(Boolean).join(": ") ||
            `Token request failed with HTTP ${response.status}`,
        ),
        { status: response.status },
      );
    }
    if (requireRefresh && payload.refresh_token) {
      await this.persistReceivedRefreshToken(payload.access_token, payload.refresh_token);
    }
    if (requireRefresh && !payload.refresh_token && body.get("grant_type") === "authorization_code") {
      throw new AppError(
        "oauth_missing_refresh",
        "Authorization code exchange did not return a refresh token. Include the offline_access scope.",
      );
    }
    return {
      access_token: payload.access_token,
      refresh_token: payload.refresh_token ?? "",
      expires_at: Date.now() + (payload.expires_in ?? 3600) * 1000,
      token_type: payload.token_type ?? "Bearer",
    };
  }

  private async persistReceivedRefreshToken(accessToken: string, refreshToken: string): Promise<void> {
    const tokens: TokenSet = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: Date.now() + 3600_000,
      token_type: "Bearer",
    };
    await this.withFileRefreshLock(() => this.persist(tokens));
  }
}

function isInvalidGrant(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /invalid_grant|login_required/i.test(message);
}
