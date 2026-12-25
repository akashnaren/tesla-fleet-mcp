import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore, type TokenStore } from "../src/auth/token-store.js";
import { tokensEqual } from "../src/auth/mcp-clients.js";
import { BoundedFailureLimiter } from "../src/auth-rate-limit.js";
import { loadConfig } from "../src/config.js";
import { SnapshotStore, snapshotFromError } from "../src/snapshot-store.js";
import { TeslaHttp } from "../src/tesla/http.js";
import { resetAuthRateLimiter, startHttp, authRateLimiterSize } from "../src/transports/http.js";
import type { TokenSet } from "../src/types.js";
import { assertVin } from "../src/vehicle-selector.js";
import { createMockFetch, createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const HTTP_TOKEN = "http-secret-token";

describe("hardening invariants", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("compares bearer tokens without leaking length", () => {
    expect(tokensEqual("short", "a-much-longer-token-value")).toBe(false);
    expect(tokensEqual("same-token-value", "same-token-value")).toBe(true);
  });

  it("bounds auth-failure buckets and still rate-limits a hot key", () => {
    const limiter = new BoundedFailureLimiter(2, 60_000, 3);
    limiter.record("a");
    limiter.record("b");
    limiter.record("c");
    limiter.record("d");
    expect(limiter.size()).toBe(3);
    limiter.record("hot");
    limiter.record("hot");
    expect(limiter.isLimited("hot")).toBe(true);
    expect(limiter.size()).toBeLessThanOrEqual(3);
  });

  it("sends security headers and keeps the auth-failure map bounded over many IPs", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      MCP_TRUST_PROXY: "1",
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(health.headers.get("x-content-type-options")).toBe("nosniff");
      expect(health.headers.get("cache-control")).toBe("no-store");
      expect(health.headers.get("referrer-policy")).toBe("no-referrer");

      for (let i = 0; i < 1_100; i += 1) {
        await fetch(`http://127.0.0.1:${address.port}/mcp`, {
          method: "POST",
          headers: {
            authorization: "Bearer wrong-token-value",
            "content-type": "application/json",
            "x-forwarded-for": `203.0.113.${i % 250}.${i}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
      }
      expect(authRateLimiterSize()).toBeLessThanOrEqual(1_024);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("retries transient GET failures and never retries mutating POST commands", async () => {
    let getCalls = 0;
    const getHttp = new TeslaHttp(
      createMockFetch((call) => {
        if (call.method === "GET") {
          getCalls += 1;
          if (getCalls < 3) {
            return jsonResponse({ error: "unavailable" }, 503);
          }
        }
        return jsonResponse({ response: [] });
      }).fetchImpl,
    );
    await expect(
      getHttp.request({
        method: "GET",
        path: "/api/1/vehicles",
        token: "access-token-value",
        baseUrl: "https://fleet.test",
      }),
    ).resolves.toMatchObject({ status: 200 });
    expect(getCalls).toBe(3);

    let postCalls = 0;
    const postHttp = new TeslaHttp(
      createMockFetch(() => {
        postCalls += 1;
        return jsonResponse({ error: "unavailable" }, 503);
      }).fetchImpl,
    );
    await expect(
      postHttp.request({
        method: "POST",
        path: "/api/1/vehicles/7SAYGDEE5PA042427/command/door_lock",
        token: "access-token-value",
        baseUrl: "https://fleet.test",
        body: {},
      }),
    ).rejects.toMatchObject({ code: "tesla_http_error" });
    expect(postCalls).toBe(1);
  });

  it("maps network failures to a structured unreachable error", async () => {
    const http = new TeslaHttp(async () => {
      throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
    });
    await expect(
      http.request({
        method: "POST",
        path: "/api/1/vehicles/7SAYGDEE5PA042427/command/door_lock",
        token: "access-token-value",
        baseUrl: "https://fleet.test",
        body: {},
      }),
    ).rejects.toMatchObject({ code: "tesla_unreachable" });
  });

  it("keeps a rotated refresh token in memory if the token file write fails", async () => {
    const store = new FailingSaveStore({
      access_token: "access-token-old",
      refresh_token: "refresh-token-original",
      expires_at: 0,
      token_type: "Bearer",
    });
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    );
    const oauth = new OAuthClient(loadConfig(testEnv()), store, fetchImpl);
    await expect(oauth.refresh()).rejects.toThrow(/disk full/);
    await expect(oauth.currentTokens()).resolves.toMatchObject({ refresh_token: "refresh-token-rotated" });
  });

  it("leaves stored tokens unchanged after an OAuth 503", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-oauth-503-"));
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
    const { fetchImpl, calls } = createMockFetch(() => jsonResponse({ error: "unavailable" }, 503));
    const oauth = new OAuthClient(loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile })), new FileTokenStore(tokensFile), fetchImpl);
    await expect(oauth.refresh()).rejects.toMatchObject({ code: "oauth_token_failed", details: { status: 503 } });
    expect(calls).toHaveLength(1);
    const unchanged = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(unchanged.refresh_token).toBe("refresh-token-original");
  });

  it("evicts oldest snapshots when the in-memory cache is full", () => {
    const store = new SnapshotStore(2);
    const fetchedAt = new Date();
    store.set(snapshotFromError(vehicle("7SAYGDEE5PA042427"), fetchedAt, "cached_data_missing", "missing"));
    store.set(snapshotFromError(vehicle("7SAYGDEE1RF152509"), fetchedAt, "cached_data_missing", "missing"));
    store.set(snapshotFromError(vehicle("5YJ3E1EA1KF000003"), fetchedAt, "cached_data_missing", "missing"));
    expect(store.size()).toBe(2);
    expect(store.get("7SAYGDEE5PA042427")).toBeUndefined();
    expect(store.get("5YJ3E1EA1KF000003")?.vin).toBe("5YJ3E1EA1KF000003");
  });

  it("rejects malformed VINs", () => {
    expect(() => assertVin("not-a-vin")).toThrow(/17-character VIN/);
    expect(assertVin("7saygdee5pa042427")).toBe("7SAYGDEE5PA042427");
  });
});

function vehicle(vin: string) {
  return {
    id: "1",
    vehicle_id: "2",
    vin,
    display_name: "Test",
    state: "asleep",
    access_type: null,
    api_version: null,
  };
}

class FailingSaveStore implements TokenStore {
  constructor(private tokens: TokenSet) {}

  async load(): Promise<TokenSet | undefined> {
    return this.tokens;
  }

  async save(): Promise<void> {
    throw new Error("disk full");
  }
}
