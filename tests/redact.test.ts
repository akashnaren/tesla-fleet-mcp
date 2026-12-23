import { describe, expect, it } from "vitest";
import { containsSecret, redactSecrets } from "../src/redact.js";

describe("secret redaction", () => {
  it("redacts token fields and bearer values", () => {
    const redacted = redactSecrets({
      access_token: "abc",
      nested: { refresh_token: "def", vin: "5YJ3E1EA1KF000001" },
      header: "Bearer abc.def",
    });
    expect(redacted).toEqual({
      access_token: "[REDACTED]",
      nested: { refresh_token: "[REDACTED]", vin: "5YJ3E1EA1KF000001" },
      header: "[REDACTED]",
    });
    expect(containsSecret(redacted, ["abc", "def"])).toBe(false);
  });
});
