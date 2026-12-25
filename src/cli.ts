#!/usr/bin/env node
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "node:http";
import { runApproveCli } from "./approval-cli.js";
import { runAuthCli } from "./auth/cli.js";
import { runClientCli } from "./auth/client-cli.js";
import { logError, logInfo } from "./logger.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { closeHttp, startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { AppError } from "./types.js";
import { assertSafeWebhookUrl } from "./webhook.js";

async function main(): Promise<void> {
  installProcessGuards();
  const argv = process.argv.slice(2);

  if (argv[0] === "client") {
    await runClientCli(argv.slice(1));
    return;
  }

  const runtime = createRuntime();

  if (argv[0] === "auth") {
    await runAuthCli(runtime, argv.slice(1));
    return;
  }

  if (argv[0] === "approve") {
    await runApproveCli(runtime, argv.slice(1));
    return;
  }

  await runtime.usage.load();
  await runtime.snapshots.load();
  await runtime.audit.load();
  if (runtime.config.snapshotWebhookUrl) {
    await assertSafeWebhookUrl(runtime.config.snapshotWebhookUrl);
  }

  if (runtime.config.transport === "http") {
    const server = await startHttp(runtime);
    runtime.poller.start();
    installShutdown(runtime, server);
    return;
  }

  const mcp = await startStdio(runtime);
  runtime.poller.start();
  installShutdown(runtime, undefined, mcp);
}

function installShutdown(runtime: Runtime, server?: Server, mcp?: McpServer): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo(`Received ${signal}; shutting down`);
    void gracefulShutdown(runtime, server, mcp)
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

async function gracefulShutdown(runtime: Runtime, server?: Server, mcp?: McpServer): Promise<void> {
  await runtime.poller.stop();
  if (server) {
    await closeHttp(server);
  }
  if (mcp) {
    await mcp.close();
  }
  await runtime.oauth.waitForIdle();
  await runtime.store.flush?.();
  await runtime.usage.flush();
  await runtime.snapshots.flush();
  await runtime.audit.flush();
  await runtime.approvals.flush();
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
  if (error instanceof AppError) {
    logError(`${error.code}: ${error.message}`);
  } else {
    logError(error instanceof Error ? error.message : String(error));
  }
  process.exit(1);
});
