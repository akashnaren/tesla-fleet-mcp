#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const nodeModules = join(root, "node_modules");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function writeBuildOutput(result) {
  if (result.stdout) {
    process.stderr.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
}

if (!existsSync(cli)) {
  if (!existsSync(nodeModules)) {
    fail(
      [
        "tesla-fleet-mcp cannot start: node_modules is missing and dist/cli.js has not been built.",
        "From the plugin root run:",
        "  npm ci",
        "npm ci installs dependencies and runs the prepare script, which builds dist/cli.js.",
        "Then retry starting the MCP server.",
      ].join("\n"),
    );
  }

  if (!existsSync(tsc)) {
    fail(
      [
        "tesla-fleet-mcp cannot start: dist/cli.js is missing and TypeScript is not installed.",
        "From the plugin root run:",
        "  npm ci",
        "  npm run build",
        "Then retry starting the MCP server.",
      ].join("\n"),
    );
  }

  process.stderr.write("dist/cli.js is missing; building tesla-fleet-mcp...\n");
  const built = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  writeBuildOutput(built);
  if (built.status !== 0 || !existsSync(cli)) {
    fail("tesla-fleet-mcp build failed. Fix the TypeScript errors above, then retry.");
  }
}

const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
  cwd: root,
  env: process.env,
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.on("error", (error) => {
  fail(`tesla-fleet-mcp failed to start: ${error.message}`);
});
