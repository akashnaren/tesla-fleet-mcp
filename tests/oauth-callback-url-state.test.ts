import { describe, expect, it } from "vitest";
import { authorizationCodeFromPaste } from "../src/auth/callback-paste.js";

describe("oauth callback URL state requirement", () => {
  it("rejects a callback URL that has no state", () => {
    expect(() =>
      authorizationCodeFromPaste("http://localhost:8765/callback?code=url-code-1", "expected"),
    ).toThrow(/missing state/);
    expect(() =>
      authorizationCodeFromPaste("localhost:8765/callback?code=url-code-2", "expected"),
    ).toThrow(/missing state/);
    expect(() =>
      authorizationCodeFromPaste("callback.example/oauth/return?code=url-code-3", "expected"),
    ).toThrow(/missing state/);
  });

  it("keeps a bare code and a bare query without state on the previous path", () => {
    expect(authorizationCodeFromPaste("bare-code-url-state")).toBe("bare-code-url-state");
    expect(authorizationCodeFromPaste("code=query-code-1")).toBe("query-code-1");
    expect(authorizationCodeFromPaste("code=query-code-2&state=exact", "exact")).toBe("query-code-2");
  });

  it("does not echo a URL code when state is missing", () => {
    try {
      authorizationCodeFromPaste("https://localhost:8765/callback?code=secret-url-code");
      throw new Error("expected missing state");
    } catch (error) {
      expect(String(error)).not.toContain("secret-url-code");
    }
  });
});
