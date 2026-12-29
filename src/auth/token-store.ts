import { chmod, open, mkdir, readdir, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { logError } from "../logger.js";
import type { TokenSet } from "../types.js";

export interface TokenStore {
  load(): Promise<TokenSet | undefined>;
  save(tokens: TokenSet): Promise<void>;
  flush?(): Promise<void>;
}

interface TokensFileShape {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  obtained_at?: number | string;
  token_type?: string;
}

const UNIX_MS_THRESHOLD = 1e12;

export class FileTokenStore implements TokenStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<TokenSet | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      logError(`Unable to read TESLA_TOKENS_FILE; falling back to TESLA_REFRESH_TOKEN.`);
      return undefined;
    }

    try {
      const parsed = JSON.parse(raw) as TokensFileShape;
      if (!parsed.refresh_token && !parsed.access_token) {
        return undefined;
      }
      return {
        access_token: parsed.access_token ?? "",
        refresh_token: parsed.refresh_token ?? "",
        expires_at: resolveExpiresAt(parsed),
        token_type: parsed.token_type ?? "Bearer",
      };
    } catch {
      logError("TESLA_TOKENS_FILE contains corrupt JSON; falling back to TESLA_REFRESH_TOKEN.");
      return undefined;
    }
  }

  async save(tokens: TokenSet): Promise<void> {
    const run = this.writeChain.then(() => this.writeAtomic(tokens));
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async writeAtomic(tokens: TokenSet): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const payload = `${JSON.stringify(
      {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: tokens.expires_at,
        token_type: tokens.token_type,
      },
      null,
      2,
    )}\n`;
    await removeStaleTokenTemps(this.path);
    const tempPath = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(tempPath, "w", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(tempPath, this.path);
      await chmod(this.path, 0o600);
      await syncDirectory(dirname(this.path));
      await removeStaleTokenTemps(this.path);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
}

async function removeStaleTokenTemps(tokenPath: string): Promise<void> {
  const dir = dirname(tokenPath);
  const prefix = `${basename(tokenPath)}.`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"))
      .map((name) => unlink(join(dir, name)).catch(() => undefined)),
  );
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } catch {
    // Some filesystems reject directory fsync; the file fsync + rename still holds.
  } finally {
    await handle.close();
  }
}

export class MemoryTokenStore implements TokenStore {
  private tokens: TokenSet | undefined;

  constructor(initial?: TokenSet) {
    this.tokens = initial;
  }

  async load(): Promise<TokenSet | undefined> {
    return this.tokens;
  }

  async save(tokens: TokenSet): Promise<void> {
    this.tokens = tokens;
  }
}

function resolveExpiresAt(parsed: TokensFileShape): number {
  if (typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at)) {
    return parsed.expires_at;
  }
  const obtainedAtMs = parseObtainedAtMs(parsed.obtained_at);
  if (
    obtainedAtMs !== undefined &&
    typeof parsed.expires_in === "number" &&
    Number.isFinite(parsed.expires_in)
  ) {
    return obtainedAtMs + parsed.expires_in * 1000;
  }
  const jwtExpMs = jwtExpiryMs(parsed.access_token);
  if (jwtExpMs !== undefined) {
    return jwtExpMs;
  }
  return 0;
}

function parseObtainedAtMs(value: number | string | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return unixTimestampToMs(value);
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      return unixTimestampToMs(numeric);
    }
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function unixTimestampToMs(value: number): number {
  return value < UNIX_MS_THRESHOLD ? value * 1000 : value;
}

function jwtExpiryMs(accessToken: string | undefined): number | undefined {
  if (!accessToken) {
    return undefined;
  }
  const payloadSegment = accessToken.split(".")[1];
  if (!payloadSegment) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function tokenExpiryIso(tokens: TokenSet | undefined): string | null {
  if (!tokens?.expires_at) {
    return null;
  }
  return new Date(tokens.expires_at).toISOString();
}

export function isAccessTokenFresh(tokens: TokenSet | undefined, skewMs = 60_000): boolean {
  if (!tokens?.access_token || !tokens.expires_at) {
    return false;
  }
  return tokens.expires_at - skewMs > Date.now();
}
