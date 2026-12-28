import { statSync } from "node:fs";
import { stdout } from "node:process";
import { isVin } from "./vehicle-selector.js";
import { defaultConfigPath, loadXdgConfig } from "./xdg-config.js";
import type { Runtime } from "./runtime.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export async function runDoctorCli(runtime: Runtime, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const checks = await collectDoctorChecks(runtime, env);
  for (const check of checks) {
    stdout.write(`${check.ok ? "ok" : "fail"}  ${check.name}: ${check.detail}\n`);
  }
  return checks.every((check) => check.ok) ? 0 : 1;
}

export async function collectDoctorChecks(
  runtime: Runtime,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  checks.push(configPermissionCheck(env));
  checks.push(...precedenceChecks(env));
  checks.push(allowlistCheck(runtime));
  checks.push(await proxyCheck(runtime));
  checks.push(await oauthCheck(runtime));
  return checks;
}

function configPermissionCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const path = defaultConfigPath(env);
  if (process.platform === "win32") {
    return { name: "config_permissions", ok: true, detail: "POSIX mode checks skipped on Windows." };
  }
  try {
    const mode = statSync(path).mode & 0o777;
    const ok = mode === 0o600;
    return {
      name: "config_permissions",
      ok,
      detail: ok ? `${path} is 0600.` : `${path} is ${mode.toString(8)}; expected 0600.`,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "config_permissions", ok: true, detail: "No config file yet. Run tesla-fleet-mcp init." };
    }
    return { name: "config_permissions", ok: false, detail: "Unable to read config file permissions." };
  }
}

function precedenceChecks(env: NodeJS.ProcessEnv): DoctorCheck[] {
  const file = loadXdgConfig(env) ?? {};
  const keys: Array<{ envKey: string; fileValue: string | undefined }> = [
    { envKey: "TESLA_CLIENT_ID", fileValue: file.client_id },
    { envKey: "TESLA_REGION", fileValue: file.region },
    { envKey: "TESLA_ALLOWED_VINS", fileValue: file.allowed_vins?.join(",") },
    { envKey: "TESLA_DEFAULT_VIN", fileValue: file.default_vin ?? file.default_vehicle },
    { envKey: "TESLA_READ_ONLY", fileValue: file.read_only === undefined ? undefined : file.read_only ? "1" : "0" },
    { envKey: "TESLA_TOOLSETS", fileValue: file.toolsets?.join(",") },
    { envKey: "TESLA_PROXY_URL", fileValue: file.proxy_url },
  ];
  return keys.map(({ envKey, fileValue }) => {
    const envValue = env[envKey]?.trim();
    const source = envValue ? "environment" : fileValue ? "xdg" : "default";
    return {
      name: `precedence_${envKey.toLowerCase()}`,
      ok: true,
      detail: `${envKey} comes from ${source}. CLI flags override environment, then XDG, then defaults.`,
    };
  });
}

function allowlistCheck(runtime: Runtime): DoctorCheck {
  const allowed = runtime.config.allowedVins;
  if (!allowed?.length) {
    return { name: "vin_allowlist", ok: true, detail: "No TESLA_ALLOWED_VINS set; every account vehicle is eligible." };
  }
  const invalid = allowed.filter((vin) => !isVin(vin));
  if (invalid.length > 0) {
    return { name: "vin_allowlist", ok: false, detail: "TESLA_ALLOWED_VINS contains a value that is not a 17-character VIN." };
  }
  const fallback = runtime.config.defaultVehicle?.trim().toUpperCase();
  if (fallback && isVin(fallback) && !allowed.includes(fallback)) {
    return {
      name: "vin_allowlist",
      ok: false,
      detail: "TESLA_DEFAULT_VIN is outside TESLA_ALLOWED_VINS.",
    };
  }
  return { name: "vin_allowlist", ok: true, detail: `${allowed.length} allowed VIN(s) look well-formed.` };
}

async function proxyCheck(runtime: Runtime): Promise<DoctorCheck> {
  if (!runtime.config.proxyUrl) {
    return { name: "proxy_reachability", ok: true, detail: "TESLA_PROXY_URL is unset. Signed commands will return proxy_required." };
  }
  const ping = await runtime.http.ping(runtime.config.proxyUrl, true);
  return {
    name: "proxy_reachability",
    ok: ping.ok,
    detail: ping.ok ? "tesla-http-proxy responded." : `tesla-http-proxy is unreachable (${ping.error ?? ping.status ?? "error"}).`,
  };
}

async function oauthCheck(runtime: Runtime): Promise<DoctorCheck> {
  const tokens = await runtime.oauth.currentTokens();
  const present = Boolean(tokens?.refresh_token || runtime.config.refreshToken);
  if (!runtime.config.clientId) {
    return { name: "oauth_reachability", ok: false, detail: "TESLA_CLIENT_ID is missing." };
  }
  if (!present) {
    return { name: "oauth_reachability", ok: false, detail: "No refresh token. Run tesla-fleet-mcp auth or init." };
  }
  try {
    const ping = await runtime.http.ping(runtime.config.authBase, false);
    return {
      name: "oauth_reachability",
      ok: ping.ok || ping.status !== undefined,
      detail: ping.ok || ping.status !== undefined ? "OAuth host responded." : `OAuth host is unreachable (${ping.error ?? "error"}).`,
    };
  } catch (error) {
    return {
      name: "oauth_reachability",
      ok: false,
      detail: error instanceof Error ? error.message : "OAuth host is unreachable.",
    };
  }
}
