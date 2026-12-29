import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { logError, logInfo } from "./logger.js";
import type { Runtime } from "./runtime.js";
import { ingestTelemetryPayload, longevityReceiveOpen, readTelemetryBody } from "./telemetry-receiver.js";
import { AppError } from "./types.js";

export async function startTelemetryMtls(runtime: Runtime): Promise<Server | undefined> {
  if (!runtime.config.telemetryMtlsEnabled) {
    return undefined;
  }
  const certPath = runtime.config.telemetryTlsCert;
  const keyPath = runtime.config.telemetryTlsKey;
  const caPath = runtime.config.telemetryClientCa;
  if (!certPath || !keyPath || !caPath) {
    throw new AppError(
      "telemetry_mtls_unconfigured",
      "TESLA_TELEMETRY_MTLS=1 requires TESLA_TELEMETRY_TLS_CERT, TESLA_TELEMETRY_TLS_KEY, and TESLA_TELEMETRY_CLIENT_CA.",
    );
  }
  const server = createServer(
    {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
      ca: readFileSync(caPath),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (req, res) => {
      void handleMtls(runtime, req, res).catch((error: unknown) => {
        logError(`Telemetry mTLS error: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "internal_error" }));
        }
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(runtime.config.telemetryMtlsPort, runtime.config.telemetryMtlsBind, () => resolve());
  });
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : runtime.config.telemetryMtlsPort;
  logInfo(`Tesla telemetry mTLS listening on ${runtime.config.telemetryMtlsBind}:${port}`);
  return server;
}

export async function closeTelemetryMtls(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function handleMtls(
  runtime: Runtime,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const peer = (req.socket as { authorized?: boolean; getPeerCertificate?: () => { subject?: unknown } }).authorized;
  if (!peer) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "client_certificate_required" }));
    return;
  }
  const path = new URL(req.url ?? "/", "https://telemetry.invalid").pathname;
  if (path !== "/telemetry") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }
  if (!longevityReceiveOpen(runtime)) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "telemetry_receive_closed" }));
    return;
  }
  const payload = JSON.parse(await readTelemetryBody(req)) as Record<string, unknown>;
  await ingestTelemetryPayload(runtime, payload, res, { longevityOnlyWindow: false });
}
