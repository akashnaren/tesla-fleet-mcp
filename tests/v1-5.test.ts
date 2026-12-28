import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseCliFlags, applyCliFlags, readFlag } from "../src/cli-flags.js";
import { collectDoctorChecks } from "../src/doctor-cli.js";
import { runInitCli } from "../src/init-cli.js";
import { createMcpServer } from "../src/mcp/server.js";
import { TOOL_METADATA } from "../src/mcp/tool-metadata.js";
import { formatClientSnippets } from "../src/print-config.js";
import { createRuntime } from "../src/runtime.js";
import { writeXdgConfig } from "../src/xdg-config.js";
import { collectLeaks } from "../scripts/check-leaks.mjs";
import { createMockFetch, createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";

describe("v1.5.0 packaging and agent-interface polish", () => {
  it("parses --allowed-vins=VIN the same as the space-separated form", async () => {
    expect(readFlag(["--allowed-vins=A"], "--allowed-vins")).toBe("A");
    const flags = parseCliFlags(["--allowed-vins=A", "--config=/tmp/config.json"]);
    expect(flags.flags.allowedVins).toBe("A");
    expect(applyCliFlags({}, flags.flags).TESLA_ALLOWED_VINS).toBe("A");

    const dir = await mkdtemp(join(tmpdir(), "tfm-init-eq-"));
    const path = join(dir, "config.json");
    const argv = [
      "init",
      "--non-interactive",
      `--config=${path}`,
      "--client-id=client-id",
      `--allowed-vins=${ALLOWED_VIN}`,
      "--skip-discover",
      "--read-only",
    ];
    const parsed = parseCliFlags(argv);
    const env = applyCliFlags(testEnv(), parsed.flags);
    const { fetchImpl } = createMockFetch(defaultFleetHandler);
    const runtime = createRuntime(env, fetchImpl);
    const raw = argv.slice(argv.indexOf("init") + 1);
    await runInitCli(runtime, raw, env);
    const written = JSON.parse(await readFile(path, "utf8")) as { allowed_vins?: string[] };
    expect(written.allowed_vins).toEqual([ALLOWED_VIN]);
  });

  it("flags ts.net and tailnet identifiers without matching dummy hosts", () => {
    const leakedHost = ["node", "example-tailnet", "ts.net"].join(".");
    const leakedKey = ["tskey", "auth", "abcdefghijklmnopqrstuvwxyz"].join("-");
    expect(collectLeaks("sample.md", leakedHost).some((item) => item.includes("tailnet hostname"))).toBe(true);
    expect(collectLeaks("sample.md", leakedKey).some((item) => item.includes("tailnet id"))).toBe(true);
    expect(collectLeaks("sample.md", "example.ts.net")).toEqual([]);
  });

  it("prints redacted client snippets and reports doctor checks", async () => {
    const snippets = formatClientSnippets({
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
    });
    expect(snippets).toContain("Claude Desktop");
    expect(snippets).toContain("Cursor");
    expect(snippets).toContain("ChatGPT / Codex");
    expect(snippets).not.toContain("super-secret-client");
    expect(snippets).not.toContain("refresh-token-original");
    expect(snippets).not.toContain(ALLOWED_VIN);

    const dir = await mkdtemp(join(tmpdir(), "tfm-doctor-"));
    const path = join(dir, "config.json");
    writeXdgConfig(path, { client_id: "client-id", allowed_vins: [ALLOWED_VIN], read_only: true });
    await chmod(path, 0o600);
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_CONFIG_PATH: path,
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
      TESLA_CLIENT_ID: "client-id",
    });
    const checks = await collectDoctorChecks(runtime, {
      TESLA_CONFIG_PATH: path,
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
      TESLA_CLIENT_ID: "client-id",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
    });
    expect(checks.find((check) => check.name === "config_permissions")?.ok).toBe(true);
    expect(checks.find((check) => check.name === "vin_allowlist")?.ok).toBe(true);

    await writeFile(path, "{}\n");
    await chmod(path, 0o644);
    const loose = await collectDoctorChecks(runtime, { TESLA_CONFIG_PATH: path, TESLA_CLIENT_ID: "client-id" });
    expect(loose.find((check) => check.name === "config_permissions")?.ok).toBe(false);
  });

  it("auto-resolves a single allowed car and accepts vin or nickname", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
      TESLA_VEHICLE_NICKNAMES: JSON.stringify({ [ALLOWED_VIN]: "Daily" }),
    });
    const omitted = await callMcpTool(runtime, "get_vehicle", {});
    expect(omitted.isError).toBe(false);
    expect(calls.some((call) => call.url.includes(`/vehicles/${ALLOWED_VIN}`))).toBe(true);
    expect(calls.some((call) => call.url.includes(BLOCKED_VIN))).toBe(false);

    const byVin = await callMcpTool(runtime, "get_vehicle", { vin: ALLOWED_VIN });
    expect(byVin.isError).toBe(false);

    const byNick = await callMcpTool(runtime, "get_vehicle", { vehicle: "Daily" });
    expect(byNick.isError).toBe(false);

    const blocked = await callMcpTool(runtime, "get_vehicle", { vin: BLOCKED_VIN });
    expect(blocked.isError).toBe(true);
  });

  it("does not guess when several allowed cars are present", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const result = await callMcpTool(runtime, "get_vehicle", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("vehicle_required");
    expect(result.structured).toMatchObject({ code: "vehicle_required", retryable: false });
    expect(String(result.structured?.hint ?? "")).toMatch(/VIN|car/i);
  });

  it("returns structured errors, structured status, annotations, and labeled units", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        return jsonResponse({
          response: {
            charge_state: { battery_level: 72, battery_range: 200, charging_state: "Charging" },
            climate_state: { inside_temp: 21 },
            vehicle_state: { odometer: 1000 },
          },
        });
      }
      return defaultFleetHandler(call);
    });
    const denied = await callMcpTool(runtime, "door_lock", {});
    expect(denied.isError).toBe(true);
    expect(denied.structured).toMatchObject({
      code: "confirm_required",
      retryable: false,
    });
    expect(denied.structured?.hint).toBeTruthy();

    const status = await callMcpTool(runtime, "tesla_status", {});
    expect(status.isError).toBe(false);
    expect(status.structured).toBeTruthy();

    const live = await callMcpTool(runtime, "get_vehicle_data", { vehicle: ALLOWED_VIN });
    expect(live.text).toContain("battery_level_percent");
    expect(live.text).toContain("rated_range_km");
    expect(live.text).toContain("inside_temp_f");

    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = await client.listTools();
    const usage = listed.tools.find((tool) => tool.name === "get_api_usage");
    expect(usage?.annotations?.openWorldHint).toBe(false);
    expect(TOOL_METADATA.get_api_usage.annotations.openWorldHint).toBe(false);
    expect(TOOL_METADATA.list_vehicles.annotations.openWorldHint).toBe(true);
    expect(listed.tools.find((tool) => tool.name === "get_vehicle")?.inputSchema).not.toHaveProperty("properties.vin");
    await client.close();
    await server.close();
  });
});

async function callMcpTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; structured?: Record<string, unknown> }> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
      .join("\n");
    return {
      isError: result.isError === true,
      text,
      ...(result.structuredContent && typeof result.structuredContent === "object"
        ? { structured: result.structuredContent as Record<string, unknown> }
        : {}),
    };
  } finally {
    await client.close();
    await server.close();
  }
}
