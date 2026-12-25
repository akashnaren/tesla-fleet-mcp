import { ApprovalStore } from "./approval-store.js";
import { AuditLog } from "./audit-log.js";
import { OAuthClient } from "./auth/oauth.js";
import { FileTokenStore, MemoryTokenStore, type TokenStore } from "./auth/token-store.js";
import { loadConfig } from "./config.js";
import { VehiclePoller } from "./poller.js";
import { SnapshotStore } from "./snapshot-store.js";
import { TeslaClient } from "./tesla/client.js";
import { TeslaHttp } from "./tesla/http.js";
import type { AppConfig } from "./types.js";
import { UsageStore } from "./usage-store.js";

export interface Runtime {
  config: AppConfig;
  oauth: OAuthClient;
  client: TeslaClient;
  store: TokenStore;
  usage: UsageStore;
  snapshots: SnapshotStore;
  audit: AuditLog;
  approvals: ApprovalStore;
  poller: VehiclePoller;
  fetchImpl: typeof fetch;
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
  const approvals = new ApprovalStore(config.approvalFile, config.approvalSecret);
  const client = new TeslaClient(config, oauth, http, usage, approvals);
  const runtime = {
    config,
    oauth,
    client,
    store,
    usage,
    snapshots,
    audit,
    approvals,
    fetchImpl,
  } as Runtime;
  runtime.poller = new VehiclePoller(runtime, fetchImpl);
  return runtime;
}
