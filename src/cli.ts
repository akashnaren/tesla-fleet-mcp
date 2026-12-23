#!/usr/bin/env node
import type { Server } from "node:http";
import { runAuthCli } from "./auth/cli.js";
import { logError, logInfo } from "./logger.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { closeHttp, startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { assertSafeWebhookUrl } from "./webhook.js";

async function main(): Promise<void> {
  installProcessGuards();
  const argv = process.argv.slice(2);
  const runtime = createRuntime();

  if (argv[0] === "auth") {
    await runAuthCli(runtime, argv.slice(1));
    return;
  }

  await runtime.usage.load();
  if (runtime.config.snapshotWebhookUrl) {
    await assertSafeWebhookUrl(runtime.config.snapshotWebhookUrl);
  }

  if (runtime.config.transport === "http") {
    const server = await startHttp(runtime);
    runtime.poller.start();
    installShutdown(runtime, server);
    return;
  }

  await startStdio(runtime);
  runtime.poller.start();
  installShutdown(runtime);
}

function installShutdown(runtime: Runtime, server?: Server): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo(`Received ${signal}; shutting down`);
    void gracefulShutdown(runtime, server)
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        logError(error instanceof Error ? error.message : String(error));
        process.exit(1);
      });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

async function gracefulShutdown(runtime: Runtime, server?: Server): Promise<void> {
  await runtime.poller.stop();
  if (server) {
    await closeHttp(server);
  }
  await runtime.oauth.waitForIdle();
  await runtime.store.flush?.();
  await runtime.usage.flush();
}

function installProcessGuards(): void {
  process.on("unhandledRejection", (reason: unknown) => {
    logError(reason instanceof Error ? reason.message : String(reason));
  });
  process.on("uncaughtException", (error: Error) => {
    logError(error.message);
    process.exit(1);
  });
}

main().catch((error: unknown) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
