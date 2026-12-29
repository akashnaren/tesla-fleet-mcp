import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore } from "../src/auth/token-store.js";
import { loadConfig } from "../src/config.js";
import { createMockFetch, jsonResponse, testEnv } from "./helpers.js";

const ROTATED_REFRESH = "refresh-token-rotated";
const ORIGINAL_REFRESH = "refresh-token-original";

describe("rotated refresh token persist", () => {
  it("keeps a rotated refresh token on disk when work after the token response throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-rotate-crash-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(
      tokensFile,
      `${JSON.stringify({
        access_token: "access-token-old",
        refresh_token: ORIGINAL_REFRESH,
        expires_at: 0,
        token_type: "Bearer",
      })}\n`,
      { mode: 0o600 },
    );

    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({
        access_token: "access-token-value",
        refresh_token: ROTATED_REFRESH,
        expires_in: 3600,
        token_type: "Bearer",
      }),
    );

    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile }));
    const oauth = new OAuthClient(config, new FileTokenStore(tokensFile), fetchImpl);
    await expect(withCrashAfterTokenResponse(() => oauth.refresh())).rejects.toThrow(/crash after token response/);

    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe(ROTATED_REFRESH);
    expect((await stat(tokensFile)).mode & 0o777).toBe(0o600);
    await expectNoTokenTemps(dir);
  });

  it("keeps a code-exchange refresh token on disk when work after the token response throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-exchange-crash-"));
    const tokensFile = join(dir, "tokens.json");
    const { fetchImpl } = createMockFetch((call) => {
      expect(call.body).toContain("grant_type=authorization_code");
      return jsonResponse({
        access_token: "access-token-value",
        refresh_token: ROTATED_REFRESH,
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    const config = loadConfig(
      testEnv({
        TESLA_TOKENS_FILE: tokensFile,
        TESLA_CLIENT_ID: "client-id",
        TESLA_CLIENT_SECRET: "client-secret",
      }),
    );
    const oauth = new OAuthClient(config, new FileTokenStore(tokensFile), fetchImpl);
    await expect(
      withCrashAfterTokenResponse(() =>
        oauth.exchangeAuthorizationCode("unused-code", "https://localhost/callback"),
      ),
    ).rejects.toThrow(/crash after token response/);

    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe(ROTATED_REFRESH);
    expect((await stat(tokensFile)).mode & 0o777).toBe(0o600);
    await expectNoTokenTemps(dir);
  });

  it("removes leftover token temp files that still hold a previous write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-stale-temp-"));
    const tokensFile = join(dir, "tokens.json");
    const staleTemp = `${tokensFile}.99999.1.tmp`;
    await writeFile(staleTemp, `{"refresh_token":"${ORIGINAL_REFRESH}"}\n`, { mode: 0o600 });
    await chmod(staleTemp, 0o600);

    const store = new FileTokenStore(tokensFile);
    await store.save({
      access_token: "access-token-value",
      refresh_token: ROTATED_REFRESH,
      expires_at: Date.now() + 3600_000,
      token_type: "Bearer",
    });

    const names = await readdir(dir);
    expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe(ROTATED_REFRESH);
  });
});

async function withCrashAfterTokenResponse<T>(run: () => Promise<T>): Promise<T> {
  const originalParse = JSON.parse;
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    const value = originalParse(text, reviver) as unknown;
    if (
      value &&
      typeof value === "object" &&
      "refresh_token" in value &&
      (value as { refresh_token?: unknown }).refresh_token === ROTATED_REFRESH
    ) {
      Object.defineProperty(value, "expires_in", {
        enumerable: true,
        get() {
          throw new Error("crash after token response");
        },
      });
    }
    return value;
  }) as typeof JSON.parse;
  try {
    return await run();
  } finally {
    JSON.parse = originalParse;
  }
}

async function expectNoTokenTemps(dir: string): Promise<void> {
  const names = await readdir(dir);
  expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
}
