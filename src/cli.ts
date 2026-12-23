#!/usr/bin/env node
import { runAuthCli } from "./auth/cli.js";
import { logError } from "./logger.js";
import { createRuntime } from "./runtime.js";
import { startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const runtime = createRuntime();

  if (argv[0] === "auth") {
    await runAuthCli(runtime, argv.slice(1));
    return;
  }

  if (runtime.config.transport === "http") {
    await startHttp(runtime);
    return;
  }

  await startStdio(runtime);
}

main().catch((error: unknown) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
