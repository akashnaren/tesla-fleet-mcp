import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppError } from "../src/types.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

describe("fleet client", () => {
  it("lists vehicles through mocked Fleet API HTTP", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    const vehicles = await runtime.client.listVehicles();
    expect(vehicles).toHaveLength(2);
    expect(vehicles[0]).toMatchObject({
      id: "101",
      vehicle_id: "201",
      vin: "5YJ3E1EA1KF000001",
      display_name: "2023 Model Y",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    });
    expect(calls.some((call) => call.url.includes("/oauth2/v3/token"))).toBe(true);
    expect(calls.some((call) => call.authorization === "Bearer access-token-value")).toBe(true);
  });

  it("sends commands through the proxy when TESLA_PROXY_URL is set", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_PROXY_URL: "https://proxy.test",
    });
    await runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {});
    expect(calls.some((call) => call.url === "https://proxy.test/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock")).toBe(
      true,
    );
  });

  it("falls back to direct Fleet API when signing is not required", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    await runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {});
    expect(
      calls.some((call) => call.url === "https://fleet.test/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock"),
    ).toBe(true);
  });

  it("explains when a command requires TESLA_PROXY_URL", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/oauth2/v3/token")) {
        return defaultFleetHandler(call);
      }
      return jsonResponse({ error: "vehicle_command_protocol_required" }, 422);
    });
    await expect(runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {})).rejects.toMatchObject({
      code: "proxy_required",
    } satisfies Partial<AppError>);
    await expect(runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {})).rejects.toThrow(/TESLA_PROXY_URL/);
  });

  it("never returns tokens from tesla_status", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const status = await runtime.client.status();
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("access-token-value");
    expect(serialized).not.toContain("refresh-token-original");
    expect(serialized).not.toContain("super-secret-client");
    expect(status.config).toMatchObject({ region: "na", has_client_secret: true });
  });

  it("treats tesla-http-proxy HTTP 403 on /healthz as TLS reachability", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url === "https://proxy.test/healthz") {
        return jsonResponse({ error: "forbidden" }, 403);
      }
      return defaultFleetHandler(call);
    }, { TESLA_PROXY_URL: "https://proxy.test" });
    const status = await runtime.client.status();
    expect(status.proxy).toMatchObject({
      configured: true,
      reachable: true,
      proxy_reachable: true,
      status: 403,
      healthz: false,
    });
    expect(String((status.proxy as { note?: string }).note)).toMatch(/no \/healthz endpoint/);
    expect(String((status.proxy as { note?: string }).note)).toMatch(/TLS reachability/);
  });

  it("coalesces concurrent 401 refresh triggers, including a late 401 from the old access token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-401-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      JSON.stringify({
        access_token: "access-token-old",
        refresh_token: "refresh-token-original",
        expires_at: Date.now() + 3600_000,
        token_type: "Bearer",
      }),
    );

    let refreshCalls = 0;
    let releaseLate: (() => void) | undefined;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    let sawLate = false;

    const { runtime, calls } = createTestRuntime(
      async (call) => {
        if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
          refreshCalls += 1;
          return jsonResponse({
            access_token: "access-token-new",
            refresh_token: "refresh-token-rotated",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        if (
          call.url.startsWith("https://fleet.test/api/1/vehicles") &&
          call.method === "GET" &&
          !call.url.includes("/api/1/vehicles/")
        ) {
          if (call.authorization === "Bearer access-token-old") {
            if (!sawLate) {
              sawLate = true;
              await lateGate;
            }
            return jsonResponse({ error: "unauthorized" }, 401);
          }
          return defaultFleetHandler(call);
        }
        return defaultFleetHandler(call);
      },
      { TESLA_TOKENS_FILE: tokensFile },
    );

    const late = runtime.client.listVehicles();
    await waitFor(() => sawLate);
    const concurrent = Promise.all(Array.from({ length: 7 }, () => runtime.client.listVehicles()));
    const concurrentVehicles = await concurrent;
    releaseLate?.();
    const lateVehicles = await late;

    expect(concurrentVehicles.every((vehicles) => vehicles.length === 2)).toBe(true);
    expect(lateVehicles).toHaveLength(2);
    expect(refreshCalls).toBe(1);
    expect(calls.filter((call) => call.url.includes("/oauth2/v3/token"))).toHaveLength(1);
  });

  it("refreshes once and retries after a Tesla HTTP 401", async () => {
    let fleetCalls = 0;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        const rotated = call.body.includes("refresh-token-original")
          ? "refresh-token-rotated"
          : "refresh-token-next";
        const access = call.body.includes("refresh-token-original")
          ? "access-token-value"
          : "access-token-retried";
        return jsonResponse({
          access_token: access,
          refresh_token: rotated,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
        fleetCalls += 1;
        if (fleetCalls === 1) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return defaultFleetHandler(call);
      }
      return defaultFleetHandler(call);
    });

    const vehicles = await runtime.client.listVehicles();
    expect(vehicles).toHaveLength(2);
    expect(fleetCalls).toBe(2);
    expect(calls.filter((call) => call.url.includes("/oauth2/v3/token"))).toHaveLength(2);
    expect(calls.some((call) => call.authorization === "Bearer access-token-retried")).toBe(true);
  });

  it("trusts TESLA_PROXY_CA for a private tesla-http-proxy certificate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-proxy-"));
    const keyFile = join(dir, "tls-key.pem");
    const certFile = join(dir, "tls-cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ]);

    const proxy = createServer(
      {
        key: await readFile(keyFile),
        cert: await readFile(certFile),
      },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { result: true, reason: "" } }));
      },
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const address = proxy.address();
    if (!address || typeof address === "string") {
      throw new Error("proxy failed to bind");
    }

    try {
      const trusted = createTestRuntime(defaultFleetHandler, {
        TESLA_PROXY_URL: `https://127.0.0.1:${address.port}`,
        TESLA_PROXY_CA: certFile,
      });
      await expect(trusted.runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {})).resolves.toMatchObject({
        response: { result: true },
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2000) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
