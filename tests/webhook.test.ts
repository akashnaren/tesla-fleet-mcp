import { describe, expect, it } from "vitest";
import {
  assertSafeWebhookUrl,
  isBlockedAddress,
  pinWebhookTarget,
  postSnapshotWebhook,
} from "../src/webhook.js";

describe("snapshot webhook safety", () => {
  it("rejects non-https, credentialed, localhost, and unresolved webhook URLs", async () => {
    await expect(assertSafeWebhookUrl("http://hooks.example.com/tesla")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(assertSafeWebhookUrl("https://user:pass@hooks.example.com/tesla")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(assertSafeWebhookUrl("https://localhost/hook")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(assertSafeWebhookUrl("not a url")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(
      assertSafeWebhookUrl("https://hooks.example.com/tesla", async () => {
        throw new Error("dns failed");
      }),
    ).rejects.toMatchObject({ code: "webhook_url_invalid" });
  });

  it("blocks private, loopback, link-local, and CGNAT addresses", () => {
    expect(isBlockedAddress("127.0.0.1")).toBe(true);
    expect(isBlockedAddress("10.0.0.8")).toBe(true);
    expect(isBlockedAddress("192.168.1.9")).toBe(true);
    expect(isBlockedAddress("172.16.0.4")).toBe(true);
    expect(isBlockedAddress("169.254.1.1")).toBe(true);
    expect(isBlockedAddress("100.64.0.1")).toBe(true);
    expect(isBlockedAddress("::1")).toBe(true);
    expect(isBlockedAddress("1.1.1.1")).toBe(false);
  });

  it("pins the DNS result that passed the safety check", async () => {
    let lookups = 0;
    const pinned = await pinWebhookTarget("https://hooks.example.com/tesla", async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? "1.1.1.1" : "127.0.0.1" }];
    });
    expect(pinned.address).toBe("1.1.1.1");
    expect(pinned.hostname).toBe("hooks.example.com");
  });

  it("posts through a custom fetch implementation and rejects redirects and HTTP errors", async () => {
    const seen: string[] = [];
    const okFetch: typeof fetch = async (input) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    await postSnapshotWebhook(
      new URL("https://hooks.example.com/tesla"),
      { event: "ping" },
      okFetch,
      1000,
      async () => [{ address: "1.1.1.1" }],
    );
    expect(seen).toEqual(["https://hooks.example.com/tesla"]);

    await expect(
      postSnapshotWebhook(
        new URL("https://hooks.example.com/tesla"),
        { event: "ping" },
        async () => new Response("{}", { status: 302, headers: { location: "https://hooks.example.com/other" } }),
        1000,
        async () => [{ address: "1.1.1.1" }],
      ),
    ).rejects.toMatchObject({ code: "webhook_redirect" });

    await expect(
      postSnapshotWebhook(
        new URL("https://hooks.example.com/tesla"),
        { event: "ping" },
        async () => new Response("{}", { status: 500 }),
        1000,
        async () => [{ address: "1.1.1.1" }],
      ),
    ).rejects.toMatchObject({ code: "webhook_http_error" });
  });
});
