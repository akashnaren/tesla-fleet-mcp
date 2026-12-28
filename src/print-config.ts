import { stdout } from "node:process";
import { redactSecrets } from "./redact.js";

const REDACTED = "[REDACTED]";

export function runPrintConfigCli(env: NodeJS.ProcessEnv = process.env): void {
  stdout.write(`${formatClientSnippets(env)}\n`);
}

export function formatClientSnippets(env: NodeJS.ProcessEnv = process.env): string {
  const snippetEnv = redactedEnv(env);
  const claude = {
    mcpServers: {
      "tesla-fleet": {
        command: "npx",
        args: ["-y", "tesla-fleet-mcp"],
        env: snippetEnv,
      },
    },
  };
  const cursor = {
    mcpServers: {
      "tesla-fleet": {
        command: "npx",
        args: ["-y", "tesla-fleet-mcp"],
        env: snippetEnv,
      },
    },
  };
  const chatgpt = {
    mcpServers: {
      "tesla-fleet": {
        command: "npx",
        args: ["-y", "tesla-fleet-mcp"],
        env: snippetEnv,
      },
    },
  };
  return [
    "Claude Desktop — claude_desktop_config.json",
    JSON.stringify(claude, null, 2),
    "",
    "Cursor — mcp.json",
    JSON.stringify(cursor, null, 2),
    "",
    "ChatGPT / Codex — mcp.json",
    JSON.stringify(chatgpt, null, 2),
    "",
    "Replace [REDACTED] with values from the XDG config or a local env file. Never paste secrets into git.",
  ].join("\n");
}

function redactedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const keys = [
    "TESLA_CLIENT_ID",
    "TESLA_CLIENT_SECRET",
    "TESLA_REFRESH_TOKEN",
    "TESLA_TOKENS_FILE",
    "TESLA_REGION",
    "TESLA_PROXY_URL",
    "TESLA_READ_ONLY",
    "TESLA_ALLOWED_VINS",
    "MCP_TRANSPORT",
  ];
  const output: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key]?.trim();
    if (!value) {
      output[key] = key.includes("SECRET") || key.includes("TOKEN") || key.includes("VINS") ? REDACTED : "";
      continue;
    }
    const redacted = redactSecrets({ [key]: value }) as Record<string, string>;
    output[key] = isSecretKey(key) ? REDACTED : (redacted[key] ?? value);
  }
  output.MCP_TRANSPORT = output.MCP_TRANSPORT || "stdio";
  output.TESLA_REGION = output.TESLA_REGION || "na";
  output.TESLA_READ_ONLY = output.TESLA_READ_ONLY || "1";
  return output;
}

function isSecretKey(key: string): boolean {
  return /SECRET|TOKEN|VINS|VIN$/.test(key);
}
