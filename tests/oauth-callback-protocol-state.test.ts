import { describe, expect, it } from "vitest";
import { authorizationCodeFromPaste } from "../src/auth/callback-paste.js";

describe("oauth protocol-relative callback and duplicate state", () => {
  it("requires state on a protocol-relative callback URL", () => {
    expect(() =>
      authorizationCodeFromPaste("//localhost/callback?code=proto-code-1", "expected"),
    ).toThrow(/missing state/);
    expect(
      authorizationCodeFromPaste("//localhost/callback?code=proto-code-2&state=exact", "exact"),
    ).toBe("proto-code-2");
  });

  it("rejects a paste that includes state more than once", () => {
    expect(() =>
      authorizationCodeFromPaste(
        "http://localhost:8765/callback?code=dup-code-1&state=exact&state=exact",
        "exact",
      ),
    ).toThrow(/more than once/);
    expect(() =>
      authorizationCodeFromPaste("code=dup-code-2&state=exact&state=other", "exact"),
    ).toThrow(/more than once/);
    expect(() =>
      authorizationCodeFromPaste("//localhost/callback?code=dup-code-3&state=a&state=b", "a"),
    ).toThrow(/more than once/);
  });

  it("does not echo a duplicated state or code", () => {
    try {
      authorizationCodeFromPaste("code=secret-dup-code&state=secret-state&state=secret-state", "secret-state");
      throw new Error("expected duplicate state");
    } catch (error) {
      expect(String(error)).not.toContain("secret-dup-code");
      expect(String(error)).not.toContain("secret-state");
    }
  });
});
