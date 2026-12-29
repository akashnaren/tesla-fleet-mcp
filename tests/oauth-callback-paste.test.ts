import { describe, expect, it } from "vitest";
import { authorizationCodeFromPaste, parseAuthorizationPaste } from "../src/auth/callback-paste.js";

describe("oauth callback paste", () => {
  it("accepts a full callback URL, a schemeless URL, and a bare query", () => {
    expect(parseAuthorizationPaste("http://localhost:8765/callback?code=paste-code-1&state=abc")).toEqual({
      code: "paste-code-1",
      state: "abc",
    });
    expect(parseAuthorizationPaste("localhost:8765/callback?code=paste-code-2&state=abc")).toEqual({
      code: "paste-code-2",
      state: "abc",
    });
    expect(parseAuthorizationPaste("callback.example/oauth/return?code=paste-code-3&state=abc")).toEqual({
      code: "paste-code-3",
      state: "abc",
    });
    expect(parseAuthorizationPaste("code=paste-code-4&state=abc")).toEqual({
      code: "paste-code-4",
      state: "abc",
    });
    expect(parseAuthorizationPaste("?code=paste-code-5&state=abc")).toEqual({
      code: "paste-code-5",
      state: "abc",
    });
    expect(parseAuthorizationPaste("bare-code-6")).toEqual({ code: "bare-code-6" });
  });

  it("keeps state checks strict and never echoes the pasted secret", () => {
    expect(authorizationCodeFromPaste("localhost:8765/callback?code=paste-code-7&state=exact", "exact")).toBe(
      "paste-code-7",
    );
    expect(authorizationCodeFromPaste("bare-code-8")).toBe("bare-code-8");
    expect(() => authorizationCodeFromPaste("code=paste-code-9&state=exact")).toThrow(/state/);
    expect(() => authorizationCodeFromPaste("code=paste-code-9&state=other", "exact")).toThrow(/did not match/);
    try {
      authorizationCodeFromPaste("code=secret-paste-code&state=other", "exact");
      throw new Error("expected mismatch");
    } catch (error) {
      expect(String(error)).not.toContain("secret-paste-code");
    }
  });
});
