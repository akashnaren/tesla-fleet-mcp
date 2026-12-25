import { createRuntime, type Runtime } from "../src/runtime.js";

export const SAMPLE_VEHICLES = {
  response: [
    {
      id: 101,
      vehicle_id: 201,
      vin: "7SAYGDEE5PA042427",
      display_name: "2023 Model Y",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    },
    {
      id: 102,
      vehicle_id: 202,
      vin: "7SAYGDEE1RF152509",
      display_name: "2024 Model Y",
      state: "asleep",
      access_type: "DRIVER",
      api_version: 71,
    },
  ],
};

export function jsonResponse(body: unknown, status = 200, contentType = "application/json"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

export interface MockCall {
  url: string;
  method: string;
  body: string;
  authorization: string | null;
}

export function createMockFetch(handler: (call: MockCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : "";
    const headers = new Headers(init?.headers);
    const call = { url, method, body, authorization: headers.get("authorization") };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    TESLA_CLIENT_ID: "client-id",
    TESLA_CLIENT_SECRET: "super-secret-client",
    TESLA_REFRESH_TOKEN: "refresh-token-original",
    TESLA_REGION: "na",
    TESLA_FLEET_API_BASE: "https://fleet.test",
    TESLA_AUTH_BASE: "https://auth.test",
    TESLA_APPROVAL_SECRET: "approval-secret-test",
    ...overrides,
  };
}

export async function grantDadAccess(runtime: Runtime): Promise<void> {
  await runtime.approvals.grantVehicleAccess("7SAYGDEE1RF152509");
}

export function createTestRuntime(
  handler: (call: MockCall) => Response | Promise<Response>,
  env: Record<string, string> = {},
): { runtime: Runtime; calls: MockCall[] } {
  const { fetchImpl, calls } = createMockFetch(handler);
  const runtime = createRuntime(testEnv(env), fetchImpl);
  return { runtime, calls };
}

export function defaultFleetHandler(call: MockCall): Response {
  if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
    const rotated = call.body.includes("refresh-token-original")
      ? "refresh-token-rotated"
      : "refresh-token-next";
    return jsonResponse({
      access_token: "access-token-value",
      refresh_token: rotated,
      expires_in: 3600,
      token_type: "Bearer",
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  if (call.url.includes("/command/") || call.url.endsWith("/wake_up")) {
    return jsonResponse({ response: { result: true, reason: "" } });
  }
  return jsonResponse({ response: { ok: true, url: call.url } });
}
