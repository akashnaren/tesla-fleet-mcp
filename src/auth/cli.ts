import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { Runtime } from "../runtime.js";
import { AppError } from "../types.js";
import { authorizationCodeFromPaste } from "./callback-paste.js";
import { DEFAULT_SCOPES } from "./oauth.js";

export const DEFAULT_REDIRECT_URI = "http://localhost:8765/callback";

export async function runAuthCli(runtime: Runtime, argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "url":
    case "login":
      await printLogin(runtime, rest);
      return;
    case "exchange":
      await exchange(runtime, rest);
      return;
    case "refresh":
      await refresh(runtime);
      return;
    case "pair":
      pair(runtime, rest);
      return;
    case "help":
    case undefined:
      printHelp();
      return;
    default:
      throw new AppError("unknown_auth_command", `Unknown auth command '${subcommand}'. Use auth help.`);
  }
}

async function printLogin(runtime: Runtime, args: string[]): Promise<void> {
  const redirectUri = flag(args, "--redirect-uri") ?? DEFAULT_REDIRECT_URI;
  const state = randomBytes(16).toString("hex");
  const url = runtime.oauth.authorizeUrl(redirectUri, state, DEFAULT_SCOPES);
  stdout.write(`${url}\n`);
  stdout.write(`state=${state}\n`);
  stdout.write(`scopes=${DEFAULT_SCOPES}\n`);
  stdout.write("Re-consent uses prompt_missing_scopes=true so Tesla can add vehicle_charging_cmds.\n");
  stdout.write("Enable Vehicle Charging Management on the Tesla developer app under API & Scopes first.\n");
  stdout.write("Open the URL, then run: tesla-fleet-mcp auth exchange --code <code> --redirect-uri <uri>\n");
  stdout.write("This command never prints tokens or the client secret.\n");
}

async function exchange(runtime: Runtime, args: string[]): Promise<void> {
  await assertTokensFileReplaceAllowed(runtime.config.tokensFile, args.includes("--replace"));
  let pasted = flag(args, "--code");
  const redirectUri = flag(args, "--redirect-uri") ?? DEFAULT_REDIRECT_URI;
  const expectedState = flag(args, "--state");
  if (!pasted) {
    const rl = createInterface({ input: stdin, output: stdout });
    pasted = await rl.question("Authorization code or callback URL: ");
    rl.close();
  }
  const code = authorizationCodeFromPaste(pasted, expectedState);
  await runtime.oauth.exchangeAuthorizationCode(code, redirectUri);
  stdout.write("Tokens saved to TESLA_TOKENS_FILE when configured. The refresh token is not printed.\n");
}

async function assertTokensFileReplaceAllowed(tokensFile: string | undefined, replace: boolean): Promise<void> {
  if (!tokensFile || replace) {
    return;
  }
  try {
    await access(tokensFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new AppError(
    "tokens_file_exists",
    "TESLA_TOKENS_FILE already exists. Refusing to overwrite a rotated refresh token. Pass --replace only for a deliberate new login.",
  );
}

async function refresh(runtime: Runtime): Promise<void> {
  await runtime.oauth.refresh();
  stdout.write("Access token refreshed. New refresh token stored if TESLA_TOKENS_FILE is set.\n");
}

function pair(runtime: Runtime, args: string[]): void {
  const domain = flag(args, "--domain") ?? runtime.config.partnerDomain;
  if (!domain) {
    throw new AppError("missing_domain", "Pass --domain or set TESLA_PARTNER_DOMAIN for virtual key pairing.");
  }
  stdout.write(`${runtime.oauth.pairingUrl(domain)}\n`);
  stdout.write("Open this URL on a phone with the Tesla app to add the virtual key to the vehicle.\n");
}

function printHelp(): void {
  stdout.write(`Tesla Fleet auth helper

Usage:
  tesla-fleet-mcp auth url [--redirect-uri URI]
  tesla-fleet-mcp auth exchange --code CODE [--state STATE] [--redirect-uri URI] [--replace]
  tesla-fleet-mcp auth refresh
  tesla-fleet-mcp auth pair --domain example.com

--redirect-uri must exactly match a redirect URI registered on the Tesla developer application.
The default loopback example is ${DEFAULT_REDIRECT_URI}. Register that URI, or pass the URI you registered.

--code may be a bare authorization code, a callback URL with or without a scheme, or a callback query.
A callback URL, including a protocol-relative //host/callback URL, must include state.
A bare code with no URL keeps the previous behavior.
If the paste includes state, pass the matching --state from auth url. State is checked exactly.
A paste that includes state more than once is rejected.

Never paste tokens into chat logs. Prefer TESLA_TOKENS_FILE for refresh-token rotation.
auth exchange writes TESLA_TOKENS_FILE and does not print the refresh token.
If TESLA_TOKENS_FILE already exists, exchange refuses to overwrite it unless --replace is set.
`);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}
