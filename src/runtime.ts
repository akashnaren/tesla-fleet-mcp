import { dirname, join } from "node:path";
import { AuditLog } from "./audit-log.js";
import { CallFrictionLog } from "./call-friction-log.js";
import { LatencyTracker } from "./latency.js";
import { OAuthClient } from "./auth/oauth.js";
import { FileTokenStore, MemoryTokenStore, type TokenStore } from "./auth/token-store.js";
import { loadConfig } from "./config.js";
import { releaseHeldServerInstanceLock } from "./instance-lock.js";
import { VehiclePoller } from "./poller.js";
import { SnapshotStore } from "./snapshot-store.js";
import {
  abortTelemetryStopRound,
  clearTelemetryStopRetry,
  SHUTDOWN_BUDGET_MS,
  waitForTelemetryStopRound,
} from "./telemetry-budget.js";
import { TeslaClient } from "./tesla/client.js";
import { TeslaHttp } from "./tesla/http.js";
import { AppError, type AppConfig } from "./types.js";
import { UsageStore } from "./usage-store.js";

export interface Runtime {
  config: AppConfig;
  oauth: OAuthClient;
  client: TeslaClient;
  store: TokenStore;
  usage: UsageStore;
  snapshots: SnapshotStore;
  audit: AuditLog;
  callLog: CallFrictionLog;
  poller: VehiclePoller;
  fetchImpl: typeof fetch;
  latency: LatencyTracker;
  http: TeslaHttp;
  now: () => Date;
}

export function createRuntime(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Runtime {
  const config = loadConfig(env);
  const store: TokenStore = config.tokensFile
    ? new FileTokenStore(config.tokensFile)
    : new MemoryTokenStore(
        config.refreshToken
          ? {
              access_token: "",
              refresh_token: config.refreshToken,
              expires_at: 0,
              token_type: "Bearer",
            }
          : undefined,
      );
  const oauth = new OAuthClient(config, store, fetchImpl);
  const http = new TeslaHttp(
    fetchImpl,
    {
      ...(config.proxyCaFile ? { caFile: config.proxyCaFile } : {}),
      insecure: config.proxyInsecure,
    },
    config.httpTimeoutMs,
  );
  const usage = new UsageStore(config.usageFile, config.liveReadDailyCap);
  const snapshots = new SnapshotStore(64, config.snapshotFile);
  const audit = new AuditLog(config.auditFile);
  const callLog = new CallFrictionLog(
    config.callLogFile,
    () => new Date(),
    undefined,
    undefined,
    config.tokensFile ? join(dirname(config.tokensFile), "call-friction.key") : undefined,
  );
  snapshots.setOdometerLookup((vin) => callLog.lastOdometer(vin));
  snapshots.setResetLookup((vin) => callLog.lastOdometerResetAt(vin));
  snapshots.setWriteLockDatabase(
    config.snapshotFile ? join(dirname(config.snapshotFile), "snapshot-lock.sqlite") : undefined,
  );
  const client = new TeslaClient(config, oauth, http, usage);
  const runtime = {
    config,
    oauth,
    client,
    store,
    usage,
    snapshots,
    audit,
    callLog,
    fetchImpl,
    latency: new LatencyTracker(),
    http,
    now: () => new Date(),
  } as Runtime;
  runtime.poller = new VehiclePoller(runtime, fetchImpl);
  if (runtime.config.telemetryReceiverEnabled && !runtime.config.telemetryReceiverToken) {
    throw new AppError("telemetry_unconfigured", "TESLA_TELEMETRY_RECEIVER=1 requires TESLA_TELEMETRY_TOKEN.");
  }
  return runtime;
}

export async function closeRuntime(runtime: Runtime, deadlineMs = Date.now() + SHUTDOWN_BUDGET_MS): Promise<void> {
  const snapshotFlush = runtime.snapshots.shutdownFlush();
  abortTelemetryStopRound(runtime);
  runtime.oauth.stopBackgroundRefresh();
  runtime.http.close();
  clearTelemetryStopRetry(runtime);
  await snapshotFlush;
  const remaining = Math.max(0, deadlineMs - Date.now());
  await waitForTelemetryStopRound(runtime, remaining);
  abortTelemetryStopRound(runtime);
  const results = await Promise.allSettled([
    runtime.usage.flush(),
    runtime.audit.flush(),
  ]);
  runtime.callLog.close();
  releaseHeldServerInstanceLock(runtime);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}
