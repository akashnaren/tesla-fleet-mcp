import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore } from "../src/auth/token-store.js";
import { loadConfig } from "../src/config.js";
import { containsSecret } from "../src/redact.js";
import { createMockFetch, jsonResponse, testEnv } from "./helpers.js";

describe("oauth refresh and rotation", () => {
  it("refreshes an expired access token and rotates the refresh token on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-tokens-"));
    const tokensFile = join(dir, "tokens.json");
    const { fetchImpl, calls } = createMockFetch((call) => {
      expect(call.url).toBe("https://auth.test/oauth2/v3/token");
      expect(call.body).toContain("grant_type=refresh_token");
      expect(call.body).toContain("refresh_token=refresh-token-original");
      return jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    const config = loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile }));
    const store = new FileTokenStore(tokensFile);
    const oauth = new OAuthClient(config, store, fetchImpl);
    const access = await oauth.getAccessToken();
    expect(access).toBe("access-token-value");
    expect(calls).toHaveLength(1);

    const saved = JSON.parse(await readFile(tokensFile, "utf8")) as { refresh_token: string };
    expect(saved.refresh_token).toBe("refresh-token-rotated");

    const second = await oauth.getAccessToken();
    expect(second).toBe("access-token-value");
    expect(calls).toHaveLength(1);
  });

  it("does not include secrets in thrown oauth errors", async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({ error: "invalid_grant", error_description: "login_required" }, 401),
    );
    const config = loadConfig(testEnv());
    const oauth = new OAuthClient(config, new FileTokenStore(join(tmpdir(), "missing-tokens.json")), fetchImpl);
    await expect(oauth.refresh()).rejects.toThrow(/login_required/);
    try {
      await oauth.refresh();
    } catch (error) {
      expect(containsSecret(String(error), ["super-secret-client", "refresh-token-original"])).toBe(false);
    }
  });
});
