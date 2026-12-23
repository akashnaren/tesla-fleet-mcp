import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore } from "../src/auth/token-store.js";
import { loadConfig } from "../src/config.js";
import { fetchWithTimeout } from "../src/http-timeout.js";
import { TeslaHttp } from "../src/tesla/http.js";
import { postSnapshotWebhook } from "../src/webhook.js";
import { createMockFetch, jsonResponse, testEnv } from "./helpers.js";

describe("HTTP timeouts cover stalled bodies", () => {
  it("times out when headers arrive and the body never finishes", async () => {
    const fetchImpl = stalledBodyFetch();
    await expect(
      fetchWithTimeout(fetchImpl, "https://fleet.test/api/1/vehicles", { method: "GET" }, 40, "tesla_timeout", "stalled"),
    ).rejects.toMatchObject({ code: "tesla_timeout" });
  });

  it("times out a stalled Tesla body on the direct path", async () => {
    const http = new TeslaHttp(stalledBodyFetch(), undefined, 40);
    await expect(
      http.request({
        method: "GET",
        path: "/api/1/vehicles",
        token: "access-token-value",
        baseUrl: "https://fleet.test",
      }),
    ).rejects.toMatchObject({ code: "tesla_timeout" });
  });

  it("releases the refresh lock and leaves the token file unchanged after a stalled OAuth body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-oauth-stall-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      JSON.stringify({
        access_token: "access-token-old",
        refresh_token: "refresh-token-original",
        expires_at: Date.now() - 1000,
        token_type: "Bearer",
      }),
    );
    let refreshCalls = 0;
    const { fetchImpl } = createMockFetch(async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        return stalledBodyResponse();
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

  it("times out a stalled webhook body", async () => {
    await expect(
      postSnapshotWebhook(
        new URL("https://hooks.example.com/tesla"),
        { event: "ping" },
        stalledBodyFetch(),
        40,
        async () => [{ address: "1.1.1.1" }],
      ),
    ).rejects.toMatchObject({ code: "webhook_timeout" });
  });

  it("times out a proxy response whose body stalls after headers", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("proxy stall server failed to bind");
    }
    try {
      const http = new TeslaHttp(fetch, { insecure: true }, 40);
      await expect(
        http.request(
          {
            method: "POST",
            path: "/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock",
            token: "access-token-value",
            baseUrl: `http://127.0.0.1:${address.port}`,
            body: {},
          },
          true,
        ),
      ).rejects.toMatchObject({ code: "tesla_timeout" });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function stalledBodyFetch(): typeof fetch {
  return async () => stalledBodyResponse();
}

function stalledBodyResponse(): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
