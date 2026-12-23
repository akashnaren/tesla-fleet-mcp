import { describe, expect, it } from "vitest";
import type { AppError } from "../src/types.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

describe("fleet client", () => {
  it("lists vehicles through mocked Fleet API HTTP", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    const vehicles = await runtime.client.listVehicles();
    expect(vehicles).toHaveLength(2);
    expect(vehicles[0]).toMatchObject({
      id: "101",
      vehicle_id: "201",
      vin: "5YJ3E1EA1KF000001",
      display_name: "2023 Model Y",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    });
    expect(calls.some((call) => call.url.includes("/oauth2/v3/token"))).toBe(true);
    expect(calls.some((call) => call.authorization === "Bearer access-token-value")).toBe(true);
  });

  it("sends commands through the proxy when TESLA_PROXY_URL is set", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_PROXY_URL: "https://proxy.test",
    });
    await runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {});
    expect(calls.some((call) => call.url === "https://proxy.test/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock")).toBe(
      true,
    );
  });

  it("falls back to direct Fleet API when signing is not required", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    await runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {});
    expect(
      calls.some((call) => call.url === "https://fleet.test/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock"),
    ).toBe(true);
  });

  it("explains when a command requires TESLA_PROXY_URL", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/oauth2/v3/token")) {
        return defaultFleetHandler(call);
      }
      return jsonResponse({ error: "vehicle_command_protocol_required" }, 422);
    });
    await expect(runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {})).rejects.toMatchObject({
      code: "proxy_required",
    } satisfies Partial<AppError>);
    await expect(runtime.client.sendCommand("5YJ3E1EA1KF000001", "door_lock", {})).rejects.toThrow(/TESLA_PROXY_URL/);
  });

  it("never returns tokens from tesla_status", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const status = await runtime.client.status();
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("access-token-value");
    expect(serialized).not.toContain("refresh-token-original");
    expect(serialized).not.toContain("super-secret-client");
    expect(status.config).toMatchObject({ region: "na", has_client_secret: true });
  });
});
