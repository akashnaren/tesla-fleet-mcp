import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { join } from "node:path";
import { authorizationCodeFromPaste } from "./auth/callback-paste.js";
import { DEFAULT_REDIRECT_URI } from "./auth/cli.js";
import { readFlag } from "./cli-flags.js";
import { defaultConfigPath, writeXdgConfig, type XdgConfigFile } from "./xdg-config.js";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";

export async function runInitCli(
  runtime: Runtime,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const nonInteractive = argv.includes("--non-interactive");
  const configPath = readFlag(argv, "--config") ?? defaultConfigPath(env);
  const tokensFile = readFlag(argv, "--tokens-file") ?? join(configPath, "..", "tokens.json");

  const answers = nonInteractive
    ? nonInteractiveAnswers(argv, tokensFile, runtime, env)
    : await interactiveAnswers(runtime, tokensFile);

  if (answers.code) {
    runtime.config.tokensFile = answers.tokensFile;
    await runtime.oauth.exchangeAuthorizationCode(
      authorizationCodeFromPaste(answers.code, answers.expectedState),
      answers.redirectUri,
    );
  }

  const vehicles = answers.skipDiscover ? [] : await discoverVehicles(runtime);
  const selected = answers.allowedVins.length > 0 ? answers.allowedVins : vehicles.map((vehicle) => vehicle.vin);
  const nicknames: Record<string, string> = { ...answers.nicknames };
  for (const vehicle of vehicles) {
    if (selected.includes(vehicle.vin) && !nicknames[vehicle.vin] && vehicle.display_name) {
      nicknames[vehicle.vin] = vehicle.display_name;
    }
  }

  const config: XdgConfigFile = {
    client_id: answers.clientId,
    region: answers.region,
    tokens_file: answers.tokensFile,
    proxy_url: answers.proxyUrl,
    default_vin: answers.defaultVin ?? selected[0],
    allowed_vins: selected,
    nicknames,
    read_only: answers.readOnly,
    allow_sensitive_commands: answers.allowSensitive,
    blocked_commands: answers.blockedCommands,
    toolsets: answers.toolsets,
  };
  if (answers.clientSecret) {
    config.client_secret = answers.clientSecret;
  }
  writeXdgConfig(configPath, config);
  stdout.write(`Wrote ${configPath} with mode 0600.\n`);
  stdout.write("Config stays outside git. Do not copy VINs or secrets into the repository.\n");
}

interface InitAnswers {
  clientId: string;
  clientSecret?: string;
  region: string;
  tokensFile: string;
  proxyUrl?: string;
  code?: string;
  expectedState?: string;
  redirectUri: string;
  allowedVins: string[];
  nicknames: Record<string, string>;
  defaultVin?: string;
  readOnly: boolean;
  allowSensitive: boolean;
  blockedCommands: string[];
  toolsets: string[];
  skipDiscover: boolean;
}

async function interactiveAnswers(runtime: Runtime, tokensFile: string): Promise<InitAnswers> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    stdout.write("Tesla Fleet MCP setup. Secrets stay in the XDG config directory, never in git.\n");
    const clientId = (await rl.question(`Tesla client ID [${runtime.config.clientId ?? ""}]: `)).trim() || runtime.config.clientId;
    if (!clientId) {
      throw new AppError("missing_client_id", "TESLA_CLIENT_ID is required.");
    }
    const clientSecret =
      (await rl.question("Tesla client secret (leave blank to keep the current env value): ")).trim() ||
      runtime.config.clientSecret;
    const region = ((await rl.question(`Region na|eu|cn [${runtime.config.region}]: `)).trim() || runtime.config.region) as string;
    const redirectUri = (await rl.question(`Redirect URI [${DEFAULT_REDIRECT_URI}]: `)).trim() || DEFAULT_REDIRECT_URI;
    stdout.write(`${runtime.oauth.authorizeUrl(redirectUri, "init")}\n`);
    const code = (await rl.question("Paste the authorization code or callback URL (blank to skip): ")).trim() || undefined;
    const proxyUrl = (await rl.question(`tesla-http-proxy URL [${runtime.config.proxyUrl ?? ""}]: `)).trim() || runtime.config.proxyUrl;
    const readOnly = parseYes(await rl.question("Read-only mode? [Y/n]: "), true);
    const allowSensitive = readOnly ? false : parseYes(await rl.question("Allow sensitive commands? [y/N]: "), false);
    const blocked = (await rl.question("Approval-gated commands to keep blocked [actuate_trunk,remote_start_drive]: ")).trim();
    const toolsets = ((await rl.question("Toolsets [full]: ")).trim() || "full").split(",").map((item) => item.trim());
    return {
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      region,
      tokensFile,
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(code ? { code, expectedState: "init" } : {}),
      redirectUri,
      allowedVins: [],
      nicknames: {},
      readOnly,
      allowSensitive,
      blockedCommands: blocked ? blocked.split(",").map((item) => item.trim()).filter(Boolean) : ["actuate_trunk", "remote_start_drive"],
      toolsets,
      skipDiscover: false,
    };
  } finally {
    rl.close();
  }
}

function nonInteractiveAnswers(
  argv: string[],
  tokensFile: string,
  runtime: Runtime,
  env: NodeJS.ProcessEnv,
): InitAnswers {
  const clientId = readFlag(argv, "--client-id") ?? env.TESLA_CLIENT_ID ?? runtime.config.clientId;
  if (!clientId) {
    throw new AppError("missing_client_id", "TESLA_CLIENT_ID is required.");
  }
  const allowed = (readFlag(argv, "--allowed-vins") ?? env.TESLA_ALLOWED_VINS ?? runtime.config.allowedVins?.join(",") ?? "")
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  const nicknamesRaw = readFlag(argv, "--nicknames");
  const nicknames = nicknamesRaw ? (JSON.parse(nicknamesRaw) as Record<string, string>) : {};
  return {
    clientId,
    ...(readFlag(argv, "--client-secret") || env.TESLA_CLIENT_SECRET || runtime.config.clientSecret
      ? { clientSecret: readFlag(argv, "--client-secret") ?? env.TESLA_CLIENT_SECRET ?? runtime.config.clientSecret }
      : {}),
    region: readFlag(argv, "--region") ?? env.TESLA_REGION ?? runtime.config.region ?? "na",
    tokensFile: readFlag(argv, "--tokens-file") ?? tokensFile,
    ...(readFlag(argv, "--proxy-url") || runtime.config.proxyUrl
      ? { proxyUrl: readFlag(argv, "--proxy-url") ?? runtime.config.proxyUrl }
      : {}),
    ...(readFlag(argv, "--code")
      ? { code: readFlag(argv, "--code"), expectedState: readFlag(argv, "--state") ?? "init" }
      : {}),
    redirectUri: readFlag(argv, "--redirect-uri") ?? DEFAULT_REDIRECT_URI,
    allowedVins: allowed,
    nicknames,
    ...(readFlag(argv, "--default-vin") || env.TESLA_DEFAULT_VIN || runtime.config.defaultVehicle
      ? { defaultVin: readFlag(argv, "--default-vin") ?? env.TESLA_DEFAULT_VIN ?? runtime.config.defaultVehicle }
      : {}),
    readOnly: argv.includes("--read-only") || !argv.includes("--read-write"),
    allowSensitive: argv.includes("--allow-sensitive"),
    blockedCommands: (readFlag(argv, "--blocked-commands") ?? "actuate_trunk,remote_start_drive")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    toolsets: (readFlag(argv, "--toolsets") ?? env.TESLA_TOOLSETS ?? runtime.config.toolsets?.join(",") ?? "full")
      .split(",")
      .map((item) => item.trim()),
    skipDiscover: argv.includes("--skip-discover") || allowed.length > 0,
  };
}

async function discoverVehicles(runtime: Runtime): Promise<Array<{ vin: string; display_name: string }>> {
  try {
    const vehicles = await runtime.client.listVehicles({ fresh: true });
    return vehicles.map((vehicle) => ({ vin: vehicle.vin, display_name: vehicle.display_name }));
  } catch {
    stdout.write("Vehicle discovery skipped; complete OAuth first or pass --allowed-vins.\n");
    return [];
  }
}

function parseYes(value: string, fallback: boolean): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return fallback;
  }
  return normalized === "y" || normalized === "yes" || normalized === "1";
}

