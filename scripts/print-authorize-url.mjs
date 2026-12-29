#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oauthModule = join(root, "dist", "auth", "oauth.js");
const DEFAULT_REDIRECT_URI = "http://localhost:8765/callback";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readFlag(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === name) {
      return args[index + 1];
    }
    if (arg?.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

if (!existsSync(oauthModule)) {
  fail("Build first with npm run build, then rerun scripts/print-authorize-url.mjs.");
}

const { DEFAULT_SCOPES, buildAuthorizeUrl } = await import(pathToFileURL(oauthModule).href);
const clientId = process.env.TESLA_CLIENT_ID?.trim();
if (!clientId) {
  fail("TESLA_CLIENT_ID is required. This script never reads or prints TESLA_CLIENT_SECRET or tokens.");
}

const redirectUri = readFlag(process.argv.slice(2), "--redirect-uri") ?? DEFAULT_REDIRECT_URI;
const state = randomBytes(16).toString("hex");
const url = buildAuthorizeUrl({ clientId, redirectUri, state, scopes: DEFAULT_SCOPES });

process.stdout.write(`${url}\n`);
process.stdout.write(`state=${state}\n`);
process.stdout.write(`scopes=${DEFAULT_SCOPES}\n`);
process.stdout.write("Re-consent uses prompt_missing_scopes=true so Tesla can add vehicle_charging_cmds.\n");
process.stdout.write("Enable Vehicle Charging Management on the Tesla developer app under API & Scopes first.\n");
process.stdout.write("This script never prints tokens or the client secret.\n");
