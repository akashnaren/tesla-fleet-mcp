import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CHARGING_HISTORY_MAX_PAGE_SIZE } from "../src/charging-history-page.js";
import { createMcpServer } from "../src/mcp/server.js";
import { getChargingSummary } from "../src/mcp/workflows.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

describe("charging history page size", () => {
  it("accepts pageSize 50 and rejects 51 and 80 before calling Tesla", async () => {
    expect(CHARGING_HISTORY_MAX_PAGE_SIZE).toBe(50);
    const accepted = createTestRuntime(historyHandler());
    const acceptedText = await callTool(accepted.runtime, "charging_history", { pageSize: 50 });
    expect(acceptedText).toContain("page-size-ok");
    expect(accepted.calls.some((call) => call.url.includes("pageSize=50"))).toBe(true);

    for (const pageSize of [51, 80, 100]) {
      const rejected = createTestRuntime(historyHandler());
      const text = await callTool(rejected.runtime, "charging_history", { pageSize });
      expect(text.toLowerCase()).toMatch(/page.?size|too big|<=50|less than or equal to 50|maximum/);
      expect(rejected.calls.some((call) => call.url.includes("/dx/charging/history"))).toBe(false);
    }

    const alias = createTestRuntime(historyHandler());
    const aliasText = await callTool(alias.runtime, "charging_history", { page_size: 80 });
    expect(alias.calls.some((call) => call.url.includes("/dx/charging/history"))).toBe(false);
    expect(aliasText.length).toBeGreaterThan(0);
  });

  it("pages get_charging_summary with pageSize 50", async () => {
    const { runtime, calls } = createTestRuntime(historyHandler());
    await getChargingSummary(runtime, { vin: VIN });
    const historyCalls = calls.filter((call) => call.url.includes("/dx/charging/history"));
    expect(historyCalls.length).toBeGreaterThan(0);
    for (const call of historyCalls) {
      expect(new URL(call.url).searchParams.get("pageSize")).toBe("50");
    }
  });
});

function historyHandler(): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history")) {
      return jsonResponse({
        response: {
          data: [{ vin: VIN, sessionId: "page-size-ok", fees: [] }],
          totalResults: 1,
        },
      });
    }
    if (call.url.includes("/api/1/vehicles")) {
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
