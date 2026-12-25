import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLE_VEHICLES } from "./helpers.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("stdio transport", () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  let mock: ReturnType<typeof createServer> | undefined;

  afterEach(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!mock) {
        resolve();
        return;
      }
      mock.close(() => resolve());
    });
  });

  it("flushes the audit log when the client closes stdin without a signal", async () => {
    mock = createServer((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else if (url === "/api/1/vehicles") {
        res.end(JSON.stringify(SAMPLE_VEHICLES));
      } else {
        res.end(JSON.stringify({ response: { result: true } }));
      }
    });
    await new Promise<void>((resolve) => mock!.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const base = `http://127.0.0.1:${address.port}`;
    const auditFile = join(await mkdtemp(join(tmpdir(), "tesla-stdio-eof-")), "audit.jsonl");

    child = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env: {
        ...process.env,
        MCP_TRANSPORT: "stdio",
        TESLA_CLIENT_ID: "client-id",
        TESLA_CLIENT_SECRET: "super-secret-client",
        TESLA_REFRESH_TOKEN: "refresh-token-original",
        TESLA_FLEET_API_BASE: base,
        TESLA_AUTH_BASE: base,
        TESLA_REGION: "na",
        TESLA_AUDIT_FILE: auditFile,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child!.once("exit", (code) => resolve(code)));

    const rpc = createStdioRpc(child);
    await rpc.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "stdio-eof", version: "0" },
    });
    rpc.notify("notifications/initialized");
    await rpc.request("tools/call", { name: "flash_lights", arguments: { confirm: true } });
    child.stdin.end();

    await expect(exited).resolves.toBe(0);
    expect(await readFile(auditFile, "utf8")).toContain("flash_lights");
  });

  it("supports initialize, tools/list, and a mocked tools/call over stdio", async () => {
    mock = createServer((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/oauth2/v3/token")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-token-value",
            refresh_token: "refresh-token-rotated",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
        return;
      }
      if (url.startsWith("/api/1/vehicles") && req.method === "GET" && url === "/api/1/vehicles") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(SAMPLE_VEHICLES));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ response: { ok: true } }));
    });
    await new Promise<void>((resolve) => mock!.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const base = `http://127.0.0.1:${address.port}`;

    child = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env: {
        ...process.env,
        MCP_TRANSPORT: "stdio",
        TESLA_CLIENT_ID: "client-id",
        TESLA_CLIENT_SECRET: "super-secret-client",
        TESLA_REFRESH_TOKEN: "refresh-token-original",
        TESLA_FLEET_API_BASE: base,
        TESLA_AUTH_BASE: base,
        TESLA_REGION: "na",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rpc = createStdioRpc(child);
    const initialized = await rpc.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "stdio-test", version: "0" },
    });
    expect(initialized.result).toMatchObject({ serverInfo: { name: "tesla-fleet" } });
    rpc.notify("notifications/initialized");

    const listed = await rpc.request("tools/list", {});
    const names = ((listed.result as { tools: Array<{ name: string }> }).tools ?? []).map((tool) => tool.name);
    expect(names).toContain("list_vehicles");
    expect(names).toContain("tesla_status");
    expect(names).toContain("erase_user_data");

    const called = await rpc.request("tools/call", { name: "list_vehicles", arguments: {} });
    const text = ((called.result as { content: Array<{ text: string }> }).content ?? [])[0]?.text ?? "";
    expect(text).toContain("2023 Model Y");
    expect(text).not.toContain("access-token-value");
    expect(text).not.toContain("super-secret-client");
  });
});

function createStdioRpc(child: ChildProcessWithoutNullStreams) {
  let nextId = 1;
  let buffer = "";
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const message = JSON.parse(line) as { id?: number };
      if (typeof message.id === "number" && pending.has(message.id)) {
        pending.get(message.id)?.resolve(message as Record<string, unknown>);
        pending.delete(message.id);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  return {
    request(method: string, params: unknown) {
      const id = nextId++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`stdio timeout for ${method}: ${stderr}`));
        }, 10000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject,
        });
      });
    },
    notify(method: string) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
  };
}
