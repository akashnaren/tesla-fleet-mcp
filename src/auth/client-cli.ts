import { stdout } from "node:process";
import { assertKnownBlockedCommands } from "../mcp/tool-catalog.js";
import { parseBlockedCommandList } from "../safety.js";
import { AppError, type McpClientProfile } from "../types.js";
import { assertVin } from "../vehicle-selector.js";
import { generateClientToken, readMcpClientsFile, redactClientToken, updateMcpClientsFile } from "./mcp-clients-file.js";

export async function runClientCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "add":
      await addClient(rest, env);
      return;
    case "list":
      await listClients(env);
      return;
    case "revoke":
      await revokeClient(rest, env);
      return;
    case "help":
    case undefined:
      printHelp();
      return;
    default:
      throw new AppError("unknown_client_command", `Unknown client command '${subcommand}'. Use client help.`);
  }
}

async function addClient(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const path = requireClientsFile(env);
  const id = requiredFlag(args, "--name");
  const vins = optionalFlag(args, "--vins");
  const defaultVin = optionalFlag(args, "--default-vin");
  const blocked = optionalFlag(args, "--block");
  const url = optionalFlag(args, "--url");
  const allowedVehicles = vins ? parseVinList(vins, "--vins") : undefined;
  const defaultVehicle = defaultVin ? assertVin(defaultVin, "--default-vin") : undefined;
  if (defaultVehicle && allowedVehicles && !allowedVehicles.includes(defaultVehicle)) {
    throw new AppError("invalid_vin", "--default-vin must be one of the --vins allowlist entries.");
  }

  const token = generateClientToken();
  const profile: McpClientProfile = {
    id,
    token,
    defaultVehicle,
    readOnly: args.includes("--read-only") ? true : undefined,
    allowSensitiveCommands: args.includes("--allow-sensitive") ? true : undefined,
    allowedVehicles,
    allowEnergy: undefined,
    blockedCommands: blocked
      ? assertKnownBlockedCommands(parseBlockedCommandList(blocked, "--block"), "--block")
      : undefined,
  };

  await updateMcpClientsFile(path, (clients) => {
    if (clients.some((client) => client.id === id)) {
      throw new AppError("duplicate_mcp_client_id", `MCP client id '${id}' already exists.`);
    }
    return [...clients, profile];
  });

  stdout.write(`Added MCP client '${id}'.\n`);
  stdout.write(`token=${token}\n`);
  stdout.write("This token is printed once. Store it now; later list output is redacted.\n");
  stdout.write(`${connectionSnippet(url, token)}\n`);
  if (profile.allowSensitiveCommands) {
    stdout.write(
      "allow_sensitive_commands: true cannot widen TESLA_ALLOW_SENSITIVE_COMMANDS. Sensitive commands still need the global flag.\n",
    );
  }
  stdout.write("The running HTTP server reloads MCP_AUTH_TOKENS_FILE on each request. Restart only if MCP_AUTH_TOKENS is set in the environment, because that JSON takes precedence over the file.\n");
}

async function listClients(env: NodeJS.ProcessEnv): Promise<void> {
  const path = requireClientsFile(env);
  const clients = await readMcpClientsFile(path, { requirePrivateMode: true });
  const redacted = clients.map((client) => ({
    id: client.id,
    token: redactClientToken(client.token),
    default_vehicle: client.defaultVehicle ?? null,
    allowed_vehicles: client.allowedVehicles ?? null,
    read_only: client.readOnly ?? null,
    allow_sensitive_commands: client.allowSensitiveCommands ?? null,
    blocked_commands: client.blockedCommands ?? null,
  }));
  stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
}

async function revokeClient(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const path = requireClientsFile(env);
  const id = requiredFlag(args, "--name");
  let removed = false;
  await updateMcpClientsFile(path, (clients) => {
    const next = clients.filter((client) => client.id !== id);
    removed = next.length !== clients.length;
    if (!removed) {
      throw new AppError("mcp_client_not_found", `No MCP client named '${id}'.`);
    }
    return next;
  });
  stdout.write(`Revoked MCP client '${id}'.\n`);
  stdout.write("The running HTTP server reloads MCP_AUTH_TOKENS_FILE on each request, so this token stops working without a restart unless MCP_AUTH_TOKENS is set in the environment.\n");
}

function parseVinList(value: string, flag: string): string[] {
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) {
    throw new AppError("invalid_vin", `${flag} must list at least one VIN.`);
  }
  return items.map((item) => assertVin(item, flag));
}

function requireClientsFile(env: NodeJS.ProcessEnv): string {
  const path = env.MCP_AUTH_TOKENS_FILE?.trim();
  if (!path) {
    throw new AppError(
      "missing_mcp_auth_tokens_file",
      "Set MCP_AUTH_TOKENS_FILE to the clients JSON path. On Compose, use /data/mcp-auth-tokens.json.",
    );
  }
  return path;
}

function connectionSnippet(url: string | undefined, token: string): string {
  const serverUrl = url?.trim() || "https://mcp.example.com/mcp";
  return JSON.stringify(
    {
      mcpServers: {
        "tesla-fleet": {
          url: serverUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}

function requiredFlag(args: string[], name: string): string {
  const value = optionalFlag(args, name);
  if (!value) {
    throw new AppError("missing_flag", `${name} is required.`);
  }
  return value;
}

function optionalFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new AppError("missing_flag", `${name} needs a value.`);
  }
  return value;
}

function printHelp(): void {
  stdout.write(`Usage:
  tesla-fleet-mcp client add --name <id> [--vins <vin,vin>] [--default-vin <vin>] [--read-only] [--allow-sensitive] [--block <cmd,cmd>] [--url <public-mcp-url>]
  tesla-fleet-mcp client list
  tesla-fleet-mcp client revoke --name <id>

Reads and writes MCP_AUTH_TOKENS_FILE. Tokens are 256-bit base64url values. list redacts tokens.
`);
}
