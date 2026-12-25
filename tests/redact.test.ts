import { describe, expect, it } from "vitest";
import { errorResult } from "../src/mcp/result.js";
import { containsSecret, redactSecrets, redactText } from "../src/redact.js";

describe("secret redaction", () => {
  it("redacts token fields and bearer values", () => {
    const redacted = redactSecrets({
      access_token: "abc",
      nested: { refresh_token: "def", vin: "7SAYGDEE5PA042427" },
      header: "Bearer abc.def",
    });
    expect(redacted).toEqual({
      access_token: "[REDACTED]",
      nested: { refresh_token: "[REDACTED]", vin: "7SAYGDEE5PA042427" },
      header: "[REDACTED]",
    });
    expect(containsSecret(redacted, ["abc", "def"])).toBe(false);
  });

  it("redacts password, pin, and code keys", () => {
    const redacted = redactSecrets({
      password: "1234",
      pin: "9999",
      code: "auth-code",
      nested: { valet_pin: "0000" },
    });
    expect(redacted).toEqual({
      password: "[REDACTED]",
      pin: "[REDACTED]",
      code: "[REDACTED]",
      nested: { valet_pin: "[REDACTED]" },
    });
  });

  it("redacts bearer tokens in non-AppError messages", () => {
    const result = errorResult(new Error("upstream failed with Bearer leaked-access-token"));
    expect(result.content[0]?.text).toContain("[REDACTED]");
    expect(result.content[0]?.text).not.toContain("leaked-access-token");
  });

  it("redacts token assignments in free-form text", () => {
    const redacted = redactText("refresh_token=super-secret-refresh client_secret=abc123");
    expect(redacted).toContain("refresh_token=[REDACTED]");
    expect(redacted).toContain("client_secret=[REDACTED]");
    expect(redacted).not.toContain("super-secret-refresh");
    expect(redacted).not.toContain("abc123");
  });
});
