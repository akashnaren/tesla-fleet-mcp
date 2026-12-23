import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const child = spawn(process.execPath, [join(root, "scripts/start-stdio.mjs")], {
  cwd: root,
  env: {
    ...process.env,
    MCP_TRANSPORT: "stdio",
    TESLA_CLIENT_ID: "smoke-client-id",
    TESLA_CLIENT_SECRET: "smoke-client-secret",
    TESLA_REFRESH_TOKEN: "smoke-refresh-token",
    TESLA_REGION: "na",
    TESLA_FLEET_API_BASE: "http://127.0.0.1:9",
    TESLA_AUTH_BASE: "http://127.0.0.1:9",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let nextId = 1;
let buffer = "";
let stderr = "";
const pending = new Map();

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const message = JSON.parse(line);
    if (typeof message.id === "number" && pending.has(message.id)) {
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    }
  }
});

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`stdio timeout for ${method}: ${stderr}`));
    }, 20000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
    });
  });
}

try {
  const initialized = await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "stdio-smoke", version: "1.0.0" },
  });
  if (initialized.result?.serverInfo?.name !== "tesla-fleet") {
    throw new Error(`unexpected initialize result: ${JSON.stringify(initialized)}`);
  }
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const listed = await request("tools/list", {});
  const names = (listed.result?.tools ?? []).map((tool) => tool.name);
  if (!names.includes("tesla_status") || !names.includes("list_vehicles")) {
    throw new Error(`tools/list missing expected tools: ${names.join(", ")}`);
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, server: initialized.result.serverInfo, tools: names.length }, null, 2)}\n`,
  );
} finally {
  child.kill("SIGTERM");
}
