import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";
import { afterEach, describe, expect, it } from "vitest";
import { startTestMqttBroker } from "./mqtt-broker.js";

const VIN = "5YJ3E1EA1KF000001";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const children: ChildProcessWithoutNullStreams[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

describe("stop lock and refresh race", () => {
  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGTERM");
    }
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  it("does not let two unlocked stdio servers with MQTT configured run duplicate stop rounds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-mqtt-stdio-stop-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const broker = await startTestMqttBroker();
    let deletes = 0;
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "DELETE" && url.includes("/fleet_telemetry_config")) {
        deletes += 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else if (url.includes("/fleet_telemetry_config")) {
        res.end(
          JSON.stringify({
            response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
          }),
        );
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
      TESLA_TELEMETRY_MQTT_URL: broker.url,
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first);
    await waitForStderr(first, /listening on stdio/, 8_000);
    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(second);
    const secondStderr: string[] = [];
    second.stderr.on("data", (chunk) => {
      secondStderr.push(String(chunk));
    });
    const secondOutcome = await Promise.race([
      waitForStderr(second, /listening on stdio/, 8_000).then(() => "listening" as const),
      waitForExit(second, 8_000).then((code) => ({ exited: code })),
    ]);
    await delay(500);
    if (secondOutcome === "listening") {
      await publishSoc(broker.url);
      const started = Date.now();
      while (deletes < 1 && Date.now() - started < 6_000) {
        await delay(50);
      }
      await delay(1_500);
    }
    await broker.close();
    expect(secondOutcome, secondStderr.join("")).not.toBe("listening");
    expect(deletes).toBeLessThanOrEqual(4);
  }, 20_000);

  it("lets two processes share one token file without invalid_grant", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-refresh-race-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      `${JSON.stringify({ refresh_token: "refresh-token-original", expires_at: 0 }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const used = new Set<string>();
    let next = 1;
    const mock = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const params = new URLSearchParams(body);
        const refreshToken = params.get("refresh_token") ?? "";
        const reused = !refreshToken || used.has(refreshToken);
        if (!reused) {
          used.add(refreshToken);
        }
        const issued = next;
        if (!reused) {
          next += 1;
        }
        setTimeout(() => {
          res.writeHead(reused ? 401 : 200, { "content-type": "application/json" });
          if (reused) {
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "login_required" }));
            return;
          }
          res.end(
            JSON.stringify({
              access_token: `access-token-${issued}`,
              refresh_token: `refresh-token-${issued}`,
              expires_in: 3600,
              token_type: "Bearer",
            }),
          );
        }, 400);
      });
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts"), "auth", "refresh"], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts"), "auth", "refresh"], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first, second);
    const [firstExit, secondExit] = await Promise.all([waitForExit(first, 10_000), waitForExit(second, 10_000)]);
    const firstErr = await readAll(first.stderr);
    const secondErr = await readAll(second.stderr);
    expect(firstErr + secondErr).not.toMatch(/invalid_grant|login_required/);
    expect(firstExit).toBe(0);
    expect(secondExit).toBe(0);
    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token?: string };
    expect(saved.refresh_token).toMatch(/^refresh-token-/);
    expect((await stat(tokensFile)).mode & 0o777).toBe(0o600);
  });
});

async function publishSoc(url: string): Promise<void> {
  const client = mqtt.connect(url, { protocolVersion: 4, reconnectPeriod: 0 });
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => {
    client.publish(`telemetry/${VIN}/v/Soc`, "70", { qos: 1 }, (error) => (error ? reject(error) : resolve()));
  });
  await new Promise<void>((resolve) => client.end(false, {}, () => resolve()));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child did not exit")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function waitForStderr(child: ChildProcessWithoutNullStreams, pattern: RegExp, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stderr timeout: ${pattern}`)), timeoutMs);
    const onData = (chunk: Buffer | string) => {
      if (pattern.test(String(chunk))) {
        clearTimeout(timer);
        child.stderr.off("data", onData);
        resolve();
      }
    };
    child.stderr.on("data", onData);
  });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
