import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("plugin schema validation", () => {
  it("validates plugin.json and mcp.json against Agent Plugins 1.0.0", async () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const pluginSchema = JSON.parse(await readFile(join(root, "schemas/plugin.schema.json"), "utf8"));
    const mcpSchema = JSON.parse(await readFile(join(root, "schemas/mcp.schema.json"), "utf8"));
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    const mcp = JSON.parse(await readFile(join(root, "mcp.json"), "utf8"));

    expect(ajv.validate(pluginSchema, plugin), JSON.stringify(ajv.errors)).toBe(true);
    expect(ajv.validate(mcpSchema, mcp), JSON.stringify(ajv.errors)).toBe(true);
    expect(plugin.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(mcp.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    expect(plugin.extensions["org.agent-plugins.env"].variables.TESLA_CLIENT_SECRET.secret).toBe(true);
    expect(JSON.stringify(plugin)).not.toMatch(/BEGIN PRIVATE KEY|refresh-token-original|super-secret-client/);
    expect(plugin.extensions["org.agent-plugins.env"].variables.TESLA_REFRESH_TOKEN).not.toHaveProperty("value");
    expect(mcp.mcpServers["tesla-fleet"].args[0]).toBe("${PLUGIN_ROOT}/scripts/start-stdio.mjs");
    expect(mcp.mcpServers["tesla-fleet"].env.TESLA_CLIENT_ID).toBe("${TESLA_CLIENT_ID}");
    expect(mcp.mcpServers["tesla-fleet"].env.TESLA_PROXY_CA).toBe("${TESLA_PROXY_CA}");
    expect(mcp.mcpServers["tesla-fleet"].env.TESLA_PROXY_INSECURE).toBe("${TESLA_PROXY_INSECURE}");
    expect(plugin.extensions["org.agent-plugins.env"].variables).not.toHaveProperty("TESLA_SAFE_MODE");
  });
});
