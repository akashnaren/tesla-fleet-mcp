import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalStore } from "./approval-store.js";
import { AppError } from "./types.js";
import { APPROVAL_VIN, OWNER_VIN, VEHICLE_ACCESS_TTL_MS } from "./vehicle-policy.js";

const APPROVE_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Tesla approval</title>
  <style>
    body { font-family: sans-serif; margin: 1.25rem; max-width: 36rem; }
    label, button, input, select { display: block; width: 100%; margin: 0.4rem 0 0.8rem; font-size: 1rem; }
    button { padding: 0.7rem; }
    .pending { border: 1px solid #ccc; padding: 0.75rem; margin: 0.75rem 0; }
  </style>
</head>
<body>
  <h1>Tesla approval</h1>
  <p>This page is for Akash. The MCP token cannot approve. Chat yes is not approval.</p>
  <form method="post" action="/approve">
    <label>Approval secret <input type="password" name="secret" autocomplete="current-password" required></label>
    <button type="submit" name="action" value="list">Show pending</button>
    <div id="pending"></div>
    <h2>Grant without a pending request</h2>
    <label>Vehicle
      <select name="vin">
        <option value="${APPROVAL_VIN}">Dad 2024 Model Y ${APPROVAL_VIN}</option>
        <option value="${OWNER_VIN}">Akash 2023 Model Y ${OWNER_VIN}</option>
      </select>
    </label>
    <button type="submit" name="action" value="grant_vehicle">Allow dad's car for 15 minutes</button>
    <label>One-time command
      <select name="tool">
        <option value="actuate_trunk">actuate_trunk</option>
        <option value="remote_start_drive">remote_start_drive</option>
      </select>
    </label>
    <label>which_trunk (trunk only)
      <select name="which_trunk">
        <option value="rear">rear</option>
        <option value="front">front</option>
      </select>
    </label>
    <button type="submit" name="action" value="grant_command">Grant one-time command</button>
  </form>
</body>
</html>
`;

export function isApprovePath(pathname: string): boolean {
  return pathname === "/approve" || pathname === "/approve/";
}

export async function handleApprove(
  store: ApprovalStore,
  req: IncomingMessage,
  res: ServerResponse,
  readBody: (req: IncomingMessage) => Promise<unknown>,
): Promise<void> {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APPROVE_PAGE);
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  let fields: Record<string, string>;
  try {
    fields = await readApproveFields(req, readBody);
  } catch (error) {
    const status = error instanceof AppError && error.code === "payload_too_large" ? 413 : 400;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error instanceof AppError ? error.code : "invalid_request" }));
    return;
  }

  const headerSecret = headerValue(req.headers["x-tesla-approval-secret"]);
  const secret = headerSecret || fields.secret;
  if (!store.secretMatches(secret)) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  try {
    const action = fields.action || "list";
    switch (action) {
      case "list": {
        const pending = await store.listPending();
        if (wantsHtml(req)) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(renderPending(pending, secret ?? ""));
          return;
        }
        json(res, 200, { pending });
        return;
      }
      case "approve_pending": {
        const grant = await store.approvePending(fields.request_id ?? "");
        respondGrant(req, res, grant);
        return;
      }
      case "grant_vehicle": {
        const ttl = fields.ttl_ms ? Number.parseInt(fields.ttl_ms, 10) : VEHICLE_ACCESS_TTL_MS;
        const grant = await store.grantVehicleAccess(fields.vin || APPROVAL_VIN, ttl);
        respondGrant(req, res, grant);
        return;
      }
      case "grant_command": {
        const tool = fields.tool ?? "";
        const args: Record<string, unknown> = {};
        if (tool === "actuate_trunk" && fields.which_trunk) {
          args.which_trunk = fields.which_trunk;
        }
        if (fields.intent) {
          args.intent = fields.intent;
        }
        const grant = await store.grantCommand(fields.vin || OWNER_VIN, tool, args);
        respondGrant(req, res, grant);
        return;
      }
      default:
        throw new AppError("approval_invalid", "Unknown approval action.");
    }
  } catch (error) {
    const code = error instanceof AppError ? error.code : "approval_failed";
    const status = code === "approval_not_configured" ? 503 : 400;
    if (wantsHtml(req)) {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><p>${escapeHtml(error instanceof Error ? error.message : "Approval failed.")}</p>`);
      return;
    }
    json(res, status, { error: code, message: error instanceof Error ? error.message : "Approval failed." });
  }
}

async function readApproveFields(
  req: IncomingMessage,
  readBody: (req: IncomingMessage) => Promise<unknown>,
): Promise<Record<string, string>> {
  const contentType = headerValue(req.headers["content-type"]) ?? "";
  if (contentType.includes("application/json")) {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {};
    }
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number") {
        fields[key] = String(value);
      }
    }
    return fields;
  }
  const raw = await readRaw(req);
  const params = new URLSearchParams(raw);
  const fields: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    fields[key] = value;
  }
  return fields;
}

async function readRaw(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > 16_384) {
      req.destroy();
      throw new AppError("payload_too_large", "Approval body is too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function renderPending(
  pending: Array<{ id: string; kind: string; vin: string; tool: string | null; expires_at: string }>,
  secret: string,
): string {
  const rows =
    pending.length === 0
      ? "<p>No pending requests.</p>"
      : pending
          .map(
            (item) => `<form class="pending" method="post" action="/approve">
        <input type="hidden" name="secret" value="${escapeHtml(secret)}">
        <input type="hidden" name="request_id" value="${escapeHtml(item.id)}">
        <p>${escapeHtml(item.kind)} ${escapeHtml(item.vin)} ${escapeHtml(item.tool ?? "")}</p>
        <p>Expires ${escapeHtml(item.expires_at)}</p>
        <button type="submit" name="action" value="approve_pending">Approve</button>
      </form>`,
          )
          .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pending approvals</title></head><body><h1>Pending approvals</h1>${rows}<p><a href="/approve">Back</a></p></body></html>`;
}

function respondGrant(req: IncomingMessage, res: ServerResponse, grant: { id: string; kind: string; vin: string; tool: string | null; expires_at: string }): void {
  if (wantsHtml(req)) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><p>Granted ${escapeHtml(grant.kind)} for ${escapeHtml(grant.vin)}${grant.tool ? ` ${escapeHtml(grant.tool)}` : ""}. Expires ${escapeHtml(grant.expires_at)}.</p><p><a href="/approve">Back</a></p>`,
    );
    return;
  }
  json(res, 200, {
    ok: true,
    grant: { id: grant.id, kind: grant.kind, vin: grant.vin, tool: grant.tool, expires_at: grant.expires_at },
  });
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = headerValue(req.headers.accept) ?? "";
  const contentType = headerValue(req.headers["content-type"]) ?? "";
  return contentType.includes("application/x-www-form-urlencoded") || accept.includes("text/html");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
