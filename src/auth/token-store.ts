import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError, type TokenSet } from "../types.js";

export interface TokenStore {
  load(): Promise<TokenSet | undefined>;
  save(tokens: TokenSet): Promise<void>;
}

interface TokensFileShape {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  token_type?: string;
}

export class FileTokenStore implements TokenStore {
  constructor(private readonly path: string) {}

  async load(): Promise<TokenSet | undefined> {
    try {
      const raw = await readFile(this.path, "utf8");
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw new AppError("tokens_file_unreadable", `Unable to read TESLA_TOKENS_FILE: ${this.path}`);
    }
  }

  async save(tokens: TokenSet): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const payload = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: tokens.expires_at,
      token_type: tokens.token_type,
    };
    await writeFile(this.path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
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
