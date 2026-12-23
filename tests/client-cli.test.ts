import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMcpClients } from "../src/auth/mcp-clients.js";
import { runClientCli } from "../src/auth/client-cli.js";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

describe("MCP client helper", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("adds a client to MCP_AUTH_TOKENS_FILE with a 0600 atomic write and prints the token once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-clients-"));
    const path = join(dir, "mcp-auth-tokens.json");
    const output = await captureStdout(() =>
      runClientCli(["add", "--name", "family-phone", "--vins", VIN, "--default-vin", VIN, "--read-only"], {
        MCP_AUTH_TOKENS_FILE: path,
      }),
    );
    const token = output.match(/^token=(\S+)$/m)?.[1];
    expect(token).toBeTruthy();
    expect(token!.length).toBeGreaterThanOrEqual(32);
    expect(output).toContain("Authorization");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(path, "utf8")) as Array<{ id: string; token: string; read_only: boolean }>;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.id).toBe("family-phone");
    expect(saved[0]?.token).toBe(token);
    expect(saved[0]?.read_only).toBe(true);

    const listed = await captureStdout(() => runClientCli(["list"], { MCP_AUTH_TOKENS_FILE: path }));
    expect(listed).not.toContain(token);
    expect(listed).toContain("family-phone");
    expect(listed).toMatch(/…/);

    const loaded = loadMcpClients(testEnv({ MCP_AUTH_TOKENS_FILE: path }));
    expect(loaded[0]?.allowedVehicles).toEqual([VIN]);
  });

  it("rejects invalid VINs and command names with the server validators", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-clients-"));
    const path = join(dir, "mcp-auth-tokens.json");
    await expect(
      runClientCli(["add", "--name", "family-phone", "--vins", "not-a-vin"], { MCP_AUTH_TOKENS_FILE: path }),
    ).rejects.toMatchObject({ code: "invalid_vin" });
    await expect(
      runClientCli(["add", "--name", "family-phone", "--block", "actuate_trunk,"], { MCP_AUTH_TOKENS_FILE: path }),
    ).rejects.toMatchObject({ code: "blocked_commands_invalid" });
  });

  it("revokes a client without dropping other entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-clients-"));
    const path = join(dir, "mcp-auth-tokens.json");
    await captureStdout(() => runClientCli(["add", "--name", "family-phone", "--read-only"], { MCP_AUTH_TOKENS_FILE: path }));
    await captureStdout(() => runClientCli(["add", "--name", "owner-laptop"], { MCP_AUTH_TOKENS_FILE: path }));
    await captureStdout(() => runClientCli(["revoke", "--name", "family-phone"], { MCP_AUTH_TOKENS_FILE: path }));
    const saved = JSON.parse(await readFile(path, "utf8")) as Array<{ id: string }>;
    expect(saved.map((entry) => entry.id)).toEqual(["owner-laptop"]);
  });

  it("refuses to rewrite a clients file that is not mode 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-clients-"));
    const path = join(dir, "mcp-auth-tokens.json");
    await writeFile(path, "[]\n", { mode: 0o644 });
    await expect(
      runClientCli(["add", "--name", "family-phone"], { MCP_AUTH_TOKENS_FILE: path }),
    ).rejects.toMatchObject({ code: "mcp_auth_tokens_file_permissions" });
  });

  it("reloads MCP_AUTH_TOKENS_FILE so a revoked token stops working", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-clients-"));
    const path = join(dir, "mcp-auth-tokens.json");
    const added = await captureStdout(() =>
      runClientCli(["add", "--name", "family-phone"], { MCP_AUTH_TOKENS_FILE: path }),
    );
    const token = added.match(/^token=(\S+)$/m)?.[1];
    if (!token) {
      throw new Error("missing token");
    }

    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS_FILE: path,
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const allowed = await initialize(address.port, token);
      expect(allowed.status).toBe(200);
      await captureStdout(() => runClientCli(["revoke", "--name", "family-phone"], { MCP_AUTH_TOKENS_FILE: path }));
      const denied = await initialize(address.port, token);
      expect(denied.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

async function initialize(port: number, token: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join("");
}
