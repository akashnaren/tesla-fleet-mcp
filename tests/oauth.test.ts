import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAuthCli } from "../src/auth/cli.js";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore, type TokenStore } from "../src/auth/token-store.js";
import type { TokenSet } from "../src/types.js";
import { loadConfig } from "../src/config.js";
import { containsSecret } from "../src/redact.js";
import { createRuntime } from "../src/runtime.js";
import { createMockFetch, jsonResponse, testEnv } from "./helpers.js";

describe("oauth refresh and rotation", () => {
  it("refreshes an expired access token and rotates the refresh token on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-tokens-"));
    const tokensFile = join(dir, "tokens.json");
    const { fetchImpl, calls } = createMockFetch((call) => {
      expect(call.url).toBe("https://auth.test/oauth2/v3/token");
      expect(call.body).toContain("grant_type=refresh_token");
      expect(call.body).toContain("refresh_token=refresh-token-original");
      return jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile }));
    const store = new FileTokenStore(tokensFile);
    const oauth = new OAuthClient(config, store, fetchImpl);
    const access = await oauth.getAccessToken();
    expect(access).toBe("access-token-value");
    expect(calls).toHaveLength(1);

    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe("refresh-token-rotated");

    const second = await oauth.getAccessToken();
    expect(second).toBe("access-token-value");
    expect(calls).toHaveLength(1);
  });

  it("does not include secrets in thrown oauth errors", async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({ error: "invalid_grant", error_description: "login_required" }, 401),
    );
    const config = loadConfig(testEnv());
    const oauth = new OAuthClient(config, new FileTokenStore(join(tmpdir(), "missing-tokens.json")), fetchImpl);
    await expect(oauth.refresh()).rejects.toThrow(/login_required/);
    try {
      await oauth.refresh();
    } catch (error) {
      expect(containsSecret(String(error), ["super-secret-client", "refresh-token-original"])).toBe(false);
    }
  });

  it("redacts Tesla error_description values that contain bearer tokens", async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse(
        { error: "invalid_grant", error_description: "rejected Bearer leaked-access-token" },
        401,
      ),
    );
    const config = loadConfig(testEnv());
    const oauth = new OAuthClient(config, new FileTokenStore(join(tmpdir(), "missing-tokens.json")), fetchImpl);
    await expect(oauth.refresh()).rejects.toThrow(/\[REDACTED\]/);
    try {
      await oauth.refresh();
    } catch (error) {
      expect(String(error)).not.toContain("leaked-access-token");
    }
  });

  it("coalesces concurrent refreshes into a single token request", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchImpl, calls } = createMockFetch(async () => {
      await gate;
      return jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });
    const dir = await mkdtemp(join(tmpdir(), "tesla-concurrent-"));
    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: join(dir, "tokens.json") }));
    const oauth = new OAuthClient(config, new FileTokenStore(join(dir, "tokens.json")), fetchImpl);
    const first = oauth.getAccessToken();
    const second = oauth.getAccessToken();
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual(["access-token-value", "access-token-value"]);
    expect(calls).toHaveLength(1);
  });

  it("does not rotate again when a late 401 re-enters refresh after the access token already changed", async () => {
    let refreshCalls = 0;
    const store = new RacingTokenStore({
      access_token: "access-token-old",
      refresh_token: "refresh-token-original",
      expires_at: Date.now() + 3600_000,
      token_type: "Bearer",
    });
    const { fetchImpl } = createMockFetch(() => {
      refreshCalls += 1;
      return jsonResponse({
        access_token: `access-token-new-${refreshCalls}`,
        refresh_token: `refresh-token-rotated-${refreshCalls}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    });
    const oauth = new OAuthClient(loadConfig(testEnv()), store, fetchImpl);

    store.holdNextLoad();
    const staleRead = oauth.currentTokens();
    await waitFor(() => store.heldLoads === 1);

    const first = await oauth.refreshAfterUnauthorized("access-token-old");
    expect(first).toBe("access-token-new-1");
    store.releaseHeldLoads();

    await expect(staleRead).resolves.toMatchObject({ access_token: "access-token-new-1" });
    const late = await oauth.refreshAfterUnauthorized("access-token-old");
    expect(late).toBe("access-token-new-1");
    expect(refreshCalls).toBe(1);
  });

  it("releases the refresh lock after a timed-out rotation and leaves the token file unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-timeout-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      JSON.stringify({
        access_token: "access-token-old",
        refresh_token: "refresh-token-original",
        expires_at: 0,
        token_type: "Bearer",
      }),
    );
    let refreshCalls = 0;
    const { fetchImpl } = createMockFetch(async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });
    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile, TESLA_HTTP_TIMEOUT_MS: "40" }));
    const oauth = new OAuthClient(config, new FileTokenStore(tokensFile), fetchImpl);
    await expect(oauth.refresh()).rejects.toMatchObject({ code: "oauth_timeout" });
    const unchanged = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(unchanged.refresh_token).toBe("refresh-token-original");
    await expect(oauth.refresh()).resolves.toMatchObject({ refresh_token: "refresh-token-rotated" });
    expect(refreshCalls).toBe(2);
  });

  it("persists tokens atomically with mode 0600 and falls back when the file is corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-tokens-"));
    const tokensFile = join(dir, "tokens.json");
    const store = new FileTokenStore(tokensFile);
    await store.save({
      access_token: "access-token-value",
      refresh_token: "refresh-token-rotated",
      expires_at: Date.now() + 3600_000,
      token_type: "Bearer",
    });
    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe("refresh-token-rotated");
    expect((await stat(tokensFile)).mode & 0o777).toBe(0o600);

    await writeFile(tokensFile, "{not-json", "utf8");
    const { fetchImpl, calls } = createMockFetch((call) => {
      expect(call.body).toContain("refresh_token=refresh-token-original");
      return jsonResponse({
        access_token: "access-token-fallback",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });
    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile }));
    const oauth = new OAuthClient(config, store, fetchImpl);
    await expect(oauth.getAccessToken()).resolves.toBe("access-token-fallback");
    expect(calls).toHaveLength(1);
  });

  it("refuses to overwrite an existing token file during auth exchange", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-tokens-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      `${JSON.stringify({
        access_token: "access-token-rotated",
        refresh_token: "refresh-token-rotated",
        expires_at: Date.now() + 3600_000,
        token_type: "Bearer",
      })}\n`,
      { mode: 0o600 },
    );

    const runtime = createRuntime(
      testEnv({
        TESLA_TOKENS_FILE: tokensFile,
        TESLA_CLIENT_ID: "client-id",
        TESLA_CLIENT_SECRET: "client-secret",
      }),
    );

    await expect(
      runAuthCli(runtime, ["exchange", "--code", "unused-code", "--redirect-uri", "https://localhost/callback"]),
    ).rejects.toThrow(/already exists/);

    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe("refresh-token-rotated");
  });
});

class RacingTokenStore implements TokenStore {
  heldLoads = 0;
  private tokens: TokenSet;
  private hold = false;
  private releaseHold: (() => void) | undefined;
  private holdGate: Promise<void> | undefined;

  constructor(tokens: TokenSet) {
    this.tokens = tokens;
  }

  holdNextLoad(): void {
    this.hold = true;
    this.holdGate = new Promise((resolve) => {
      this.releaseHold = resolve;
    });
  }

  releaseHeldLoads(): void {
    this.hold = false;
    this.releaseHold?.();
  }

  async load(): Promise<TokenSet | undefined> {
    const snapshot = { ...this.tokens };
    if (this.hold && this.holdGate) {
      this.hold = false;
      this.heldLoads += 1;
      await this.holdGate;
    }
    return snapshot;
  }

  async save(tokens: TokenSet): Promise<void> {
    this.tokens = tokens;
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2000) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
