import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function validate(ajv, schema, data, label) {
  const validateFn = ajv.compile(schema);
  const ok = validateFn(data);
  if (!ok) {
    const details = (validateFn.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message}`)
      .join("\n");
    throw new Error(`${label} failed schema validation:\n${details}`);
  }
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const pluginSchema = await loadJson(join(root, "schemas/plugin.schema.json"));
const mcpSchema = await loadJson(join(root, "schemas/mcp.schema.json"));
const plugin = await loadJson(join(root, "plugin.json"));
const mcp = await loadJson(join(root, "mcp.json"));
const serverManifest = await loadJson(join(root, "server.json"));
const pkg = await loadJson(join(root, "package.json"));

validate(ajv, pluginSchema, plugin, "plugin.json");
validate(ajv, mcpSchema, mcp, "mcp.json");

if (plugin.name !== "tesla-fleet") {
  throw new Error("plugin.json name must be tesla-fleet");
}
const startScript = mcp.mcpServers?.["tesla-fleet"]?.args?.[0];
if (startScript !== "${PLUGIN_ROOT}/scripts/start-stdio.mjs") {
  throw new Error("mcp.json must start the stdio launcher at ${PLUGIN_ROOT}/scripts/start-stdio.mjs");
}
if (!plugin.extensions?.["org.agent-plugins.env"]?.variables?.TESLA_CLIENT_SECRET) {
  throw new Error("plugin.json must declare env secret variables without values");
}

const serialized = JSON.stringify({ plugin, mcp });
if (serialized.includes("TESLA_CLIENT_SECRET=") || /refresh-token-|BEGIN PRIVATE KEY/.test(serialized)) {
  throw new Error("plugin files must not contain secret values");
}

if (serverManifest.version !== pkg.version || plugin.version !== pkg.version) {
  throw new Error("plugin.json and server.json versions must match package.json");
}
if (serverManifest.name !== "io.github.akashnaren/tesla-fleet-mcp") {
  throw new Error("server.json name must be io.github.akashnaren/tesla-fleet-mcp");
}

console.log("plugin.json, mcp.json, and server.json passed schema validation");
