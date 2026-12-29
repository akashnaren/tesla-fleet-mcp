#!/usr/bin/env node
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "node:http";
import type { Server as HttpsServer } from "node:https";
import { runAuthCli } from "./auth/cli.js";
import { runClientCli } from "./auth/client-cli.js";
import { applyCliFlags, parseCliFlags } from "./cli-flags.js";
import { runDoctorCli } from "./doctor-cli.js";
import { runInitCli } from "./init-cli.js";
import { runOdometerCli } from "./odometer-cli.js";
import { runPrintConfigCli } from "./print-config.js";
import { warnIfLooseSecretFile } from "./file-permissions.js";
import { logError, logInfo } from "./logger.js";
import { redactError } from "./redact.js";
import { defaultConfigPath } from "./xdg-config.js";
import { holdServerInstanceLock } from "./instance-lock.js";
import { closeLongevityStore } from "./longevity-store.js";
import { closeRuntime, createRuntime, type Runtime } from "./runtime.js";
import { SNAPSHOT_DEFERRED_EXIT_CODE } from "./snapshot-store.js";
import { abortTelemetryStopRound, armTelemetryStopRetry, SHUTDOWN_BUDGET_MS } from "./telemetry-budget.js";
import { closeTelemetryMqtt, startTelemetryMqtt, type TelemetryMqttHandle } from "./telemetry-mqtt.js";
import { closeTelemetryMtls, startTelemetryMtls } from "./telemetry-mtls.js";
import { closeHttp, startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { AppError } from "./types.js";
import { assertSafeWebhookUrl } from "./webhook.js";

async function main(): Promise<void> {
  installProcessGuards();
  const parsed = parseCliFlags(process.argv.slice(2));
  const argv = parsed.rest;
  const env = applyCliFlags(process.env, parsed.flags);

  if (argv[0] === "client") {
    await runClientCli(argv.slice(1));
    return;
  }

  if (argv[0] === "print-config") {
    runPrintConfigCli(env);
    return;
  }

  const runtime = createRuntime(env);
  warnIfLooseSecretFile(defaultConfigPath(env), "Config file");
  warnIfLooseSecretFile(runtime.config.tokensFile, "Token file");
  if (argv[0] !== undefined) {
    runtime.snapshots.setLockWait("blocking");
    runtime.callLog.setBusyTimeoutMs(5_000);
  }

  if (argv[0] === "auth") {
    await runAuthCli(runtime, argv.slice(1));
    return;
  }

  if (argv[0] === "doctor") {
    const code = await runDoctorCli(runtime, env);
    process.exit(code);
  }

  if (argv[0] === "odometer") {
    try {
      await runOdometerCli(runtime, argv.slice(1));
    } catch (error) {
      if (error instanceof AppError && error.code === "snapshot_deferred") {
        logError(`${error.code}: ${error.message}`);
        process.exitCode = SNAPSHOT_DEFERRED_EXIT_CODE;
        return;
      }
      throw error;
    } finally {
      await closeRuntime(runtime);
    }
    return;
  }

  if (argv[0] === "init") {
    const raw = process.argv.slice(2);
    const initIndex = raw.indexOf("init");
    const initArgv = initIndex >= 0 ? [...raw.slice(0, initIndex), ...raw.slice(initIndex + 1)] : argv.slice(1);
    await runInitCli(runtime, initArgv, env);
    return;
  }

  holdServerInstanceLock(runtime);
  await runtime.usage.load();
  await runtime.snapshots.load();
  await runtime.audit.load();
  runtime.callLog.maintain();
  runtime.oauth.startBackgroundRefresh();
  if (runtime.config.snapshotWebhookUrl) {
    await assertSafeWebhookUrl(runtime.config.snapshotWebhookUrl);
  }

  if (runtime.config.longevityEnabled) {
    await armTelemetryStopRetry(runtime);
  }
  const mtls = await startTelemetryMtls(runtime);
  const mqttClient = await startTelemetryMqtt(runtime);
  if (runtime.config.transport === "http") {
    const server = await startHttp(runtime);
    runtime.poller.start();
    installShutdown(runtime, server, undefined, mtls, mqttClient);
    return;
  }

  const mcp = await startStdio(runtime);
  runtime.poller.start();
  installShutdown(runtime, undefined, mcp, mtls, mqttClient);
  process.stdin.once("end", () => {
    process.emit("SIGTERM", "SIGTERM");
  });
}

function installShutdown(
  runtime: Runtime,
  server?: Server,
  mcp?: McpServer,
  mtls?: HttpsServer,
  mqttClient?: TelemetryMqttHandle,
): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo(`Received ${signal}; shutting down`);
    void gracefulShutdown(runtime, server, mcp, mtls, mqttClient)
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        logError(redactError(error));
        process.exit(1);
      });
  };
  // A stdio client that closes stdin drains the event loop without sending a signal.
  process.once("beforeExit", () => {
    if (!shuttingDown) {
      shuttingDown = true;
      void gracefulShutdown(runtime, server, mcp, mtls, mqttClient)
        .then(() => {
          process.exit(0);
        })
        .catch((error: unknown) => {
          logError(redactError(error));
          process.exit(1);
        });
    }
  });
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

async function gracefulShutdown(
  runtime: Runtime,
  server?: Server,
  mcp?: McpServer,
  mtls?: HttpsServer,
  mqttClient?: TelemetryMqttHandle,
): Promise<void> {
  const deadlineMs = Date.now() + SHUTDOWN_BUDGET_MS;
  const snapshotFlush = runtime.snapshots.shutdownFlush();
  abortTelemetryStopRound(runtime);
  runtime.http.close();
  await snapshotFlush;
  const rest = (async () => {
    await runtime.poller.stop();
    if (mqttClient) {
      await closeTelemetryMqtt(mqttClient);
    }
    if (mtls) {
      await closeTelemetryMtls(mtls);
    }
    if (server) {
      await closeHttp(server);
    }
    if (mcp) {
      await mcp.close();
    }
    await runtime.oauth.waitForIdle();
    await runtime.store.flush?.();
    closeLongevityStore(runtime);
    await closeRuntime(runtime, deadlineMs);
  })();
  await Promise.race([
    rest,
    new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, deadlineMs - Date.now()));
    }),
  ]);
}

function installProcessGuards(): void {
  process.on("unhandledRejection", (reason: unknown) => {
    logError(redactError(reason));
  });
  process.on("uncaughtException", (error: Error) => {
    logError(redactError(error));
    process.exit(1);
  });
}

main().catch((error: unknown) => {
  if (error instanceof AppError) {
    logError(`${error.code}: ${redactError(error)}`);
  } else {
    logError(redactError(error));
  }
  process.exit(1);
});
