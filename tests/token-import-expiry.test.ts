import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore } from "../src/auth/token-store.js";
import { loadConfig } from "../src/config.js";
import { createMockFetch, jsonResponse, testEnv } from "./helpers.js";

const ACCESS_TOKEN = "imported-access-token";
const REFRESH_TOKEN = "imported-refresh-token";
const ROTATED_ACCESS = "refreshed-access-token";

describe("imported token file expiry", () => {
  it("computes expiry from obtained_at in Unix seconds instead of treating the token as freshly issued", async () => {
    const obtainedAtSeconds = Math.floor(Date.now() / 1000) - 2 * 3600;
    const expiresIn = 3600;
    const { access, refreshCalls, loadedExpiresAt } = await loadImportedTokens({
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: expiresIn,
      obtained_at: obtainedAtSeconds,
      token_type: "Bearer",
    });

    expect(loadedExpiresAt).toBe((obtainedAtSeconds + expiresIn) * 1000);
    expect(access).toBe(ROTATED_ACCESS);
    expect(refreshCalls).toBe(1);
  });

  it("computes expiry from obtained_at in Unix milliseconds", async () => {
    const obtainedAtMs = Date.now() - 2 * 3600 * 1000;
    const expiresIn = 3600;
    const { access, refreshCalls, loadedExpiresAt } = await loadImportedTokens({
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: expiresIn,
      obtained_at: obtainedAtMs,
      token_type: "Bearer",
    });

    expect(loadedExpiresAt).toBe(obtainedAtMs + expiresIn * 1000);
    expect(access).toBe(ROTATED_ACCESS);
    expect(refreshCalls).toBe(1);
  });

  it("computes expiry from an ISO-8601 obtained_at timestamp", async () => {
    const obtainedAtMs = Date.now() - 2 * 3600 * 1000;
    const obtainedAtIso = new Date(obtainedAtMs).toISOString();
    const expiresIn = 3600;
    const { access, refreshCalls, loadedExpiresAt } = await loadImportedTokens({
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: expiresIn,
      obtained_at: obtainedAtIso,
      token_type: "Bearer",
    });

    expect(loadedExpiresAt).toBe(Date.parse(obtainedAtIso) + expiresIn * 1000);
    expect(access).toBe(ROTATED_ACCESS);
    expect(refreshCalls).toBe(1);
  });

  it("uses a JWT exp claim when expires_at is absent", async () => {
    const expSeconds = Math.floor(Date.now() / 1000) - 30;
    const jwt = unsignedJwt({ exp: expSeconds, scp: ["openid"] });
    const { access, refreshCalls, loadedExpiresAt } = await loadImportedTokens({
      access_token: jwt,
      refresh_token: REFRESH_TOKEN,
      expires_in: 3600,
      token_type: "Bearer",
    });

    expect(loadedExpiresAt).toBe(expSeconds * 1000);
    expect(access).toBe(ROTATED_ACCESS);
    expect(refreshCalls).toBe(1);
  });

  it("treats an imported access token with unknown expiry as expired so refresh runs", async () => {
    const { access, refreshCalls, loadedExpiresAt } = await loadImportedTokens({
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: 3600,
      token_type: "Bearer",
    });

    expect(loadedExpiresAt).toBe(0);
    expect(access).toBe(ROTATED_ACCESS);
    expect(refreshCalls).toBe(1);
  });
});

async function loadImportedTokens(file: Record<string, unknown>): Promise<{
  access: string;
  refreshCalls: number;
  loadedExpiresAt: number;
}> {
  const dir = await mkdtemp(join(tmpdir(), "tesla-import-"));
  const tokensFile = join(dir, "tokens.json");
  await writeFile(tokensFile, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });

  const store = new FileTokenStore(tokensFile);
  const loaded = await store.load();
  const loadedExpiresAt = loaded?.expires_at ?? Number.NaN;

  let refreshCalls = 0;
  const { fetchImpl } = createMockFetch((call) => {
    expect(call.url).toBe("https://auth.test/oauth2/v3/token");
    expect(call.body).toContain("grant_type=refresh_token");
    refreshCalls += 1;
    return jsonResponse({
      access_token: ROTATED_ACCESS,
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
      token_type: "Bearer",
    });
  });

  const oauth = new OAuthClient(loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile })), store, fetchImpl);
  const access = await oauth.getAccessToken();
  return { access, refreshCalls, loadedExpiresAt };
}

function unsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}
