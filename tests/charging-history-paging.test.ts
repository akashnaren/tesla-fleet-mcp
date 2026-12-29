import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { allowlistFromVehicles, filterAllowlistedData } from "../src/vehicle-allowlist.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";

const allowlist = allowlistFromVehicles(
  [{ vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 }],
  [
    { vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 },
    { vin: BLOCKED_VIN, display_name: "Car B", id: "102", vehicle_id: "202", state: "online", access_type: "OWNER", api_version: 71 },
  ],
);

describe("charging_history page position", () => {
  for (const allowlisted of [false, true]) {
    for (const spelling of ["pageNo", "page_no"] as const) {
      for (const shape of ["nested", "bare"] as const) {
        it(`marks middle last and past-end pages with ${spelling}, allowlist ${allowlisted ? "on" : "off"}, ${shape} shape`, async () => {
          const env = allowlisted ? { TESLA_ALLOWED_VINS: ALLOWED_VIN } : {};
          const middle = await callHistory({ pageSize: 3, [spelling]: 2 }, env, shape, 2);
          expect(middle.has_more).toBe(true);
          expect(middle.truncated).toBe(true);

          const last = await callHistory({ pageSize: 3, [spelling]: 3 }, env, shape, 3);
          expect(last.has_more).toBe(false);
          expect(last.truncated).toBe(false);

          const past = await callHistory({ pageSize: 3, [spelling]: 4 }, env, shape, 4);
          expect(past.has_more).toBe(false);
          expect(past.truncated).toBe(false);
        });
      }
    }
  }

  it("uses the default page size when none is passed", async () => {
    const { runtime } = createTestRuntime(pagedHandler("nested", 51, 50), {});
    const first = JSON.parse(await callTool(runtime, "charging_history", {})) as {
      has_more: boolean;
      truncated: boolean;
    };
    expect(first.has_more).toBe(true);
    const last = JSON.parse(await callTool(runtime, "charging_history", { pageNo: 2 })) as {
      has_more: boolean;
      truncated: boolean;
    };
    expect(last.has_more).toBe(false);
  });
});

describe("charging allowlist total rewrite gaps", () => {
  it("rewrites a string totalResults under an allowlist", async () => {
    const payload = {
      response: {
        data: [{ vin: ALLOWED_VIN, sessionId: "keep-string-total" }],
        totalResults: "161",
      },
      totalResults: "161",
    };
    const filtered = filterAllowlistedData(payload, allowlist, "charging") as {
      totalResults: unknown;
      response: { totalResults: unknown };
    };
    expect(filtered.totalResults).toBe(1);
    expect(filtered.response.totalResults).toBe(1);

    const { runtime } = createTestRuntime(staticHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const text = await callTool(runtime, "charging_history", {});
    expect(text).toContain("keep-string-total");
    expect(text).not.toContain('"161"');
    expect(text).not.toMatch(/"totalResults":\s*"?161"?/);
  });

  it("rewrites a nonzero total when data is null", async () => {
    const payload = { data: null, totalResults: 9 };
    const filtered = filterAllowlistedData(payload, allowlist, "charging") as { totalResults: unknown; data: unknown };
    expect(filtered.data).toBeNull();
    expect(filtered.totalResults).toBe(0);

    const { runtime } = createTestRuntime(staticHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const text = await callTool(runtime, "charging_history", {});
    expect(text).not.toMatch(/"totalResults":\s*9/);
    expect(text).toContain('"totalResults":0');
  });
});

async function callHistory(
  args: Record<string, unknown>,
  env: Record<string, string>,
  shape: "nested" | "bare",
  pageNo: number,
  total = 7,
  pageSize = 3,
): Promise<{ has_more: boolean; truncated: boolean }> {
  const { runtime } = createTestRuntime(pagedHandler(shape, total, pageSize), env);
  const text = await callTool(runtime, "charging_history", { pageSize, ...args });
  return JSON.parse(text) as { has_more: boolean; truncated: boolean };
}

function pagedHandler(shape: "nested" | "bare", total: number, pageSize: number): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history")) {
      const url = new URL(call.url);
      const pageNo = Number(url.searchParams.get("pageNo") ?? "1");
      const requestedSize = Number(url.searchParams.get("pageSize") ?? String(pageSize));
      const start = (pageNo - 1) * requestedSize;
      pageSize = requestedSize;
      const count = Math.max(0, Math.min(pageSize, total - start));
      const rows = Array.from({ length: count }, (_, index) => ({
        vin: ALLOWED_VIN,
        sessionId: `page-${pageNo}-${index}`,
      }));
      if (shape === "bare") {
        return jsonResponse({ data: rows, totalResults: total });
      }
      return jsonResponse({ response: { data: rows, totalResults: total } });
    }
    if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
      return jsonResponse(SAMPLE_VEHICLES);
    }
    return defaultFleetHandler(call);
  };
}

function staticHandler(payload: unknown): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history")) {
      return jsonResponse(payload);
    }
    if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
      return jsonResponse(SAMPLE_VEHICLES);
    }
    return defaultFleetHandler(call);
  };
}

async function callTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    return content
      .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
      .join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}
