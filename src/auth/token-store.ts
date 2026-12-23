import { open, mkdir, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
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
  token_type?: string;
}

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
      const expiresAt =
        parsed.expires_at ??
        (parsed.expires_in ? Date.now() + parsed.expires_in * 1000 : 0);
      return {
        access_token: parsed.access_token ?? "",
        refresh_token: parsed.refresh_token ?? "",
        expires_at: expiresAt,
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
    const tempPath = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(tempPath, "w", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(tempPath, this.path);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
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
