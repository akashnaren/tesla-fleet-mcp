import { stdout } from "node:process";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";
import { APPROVAL_VIN, OWNER_VIN } from "./vehicle-policy.js";

export async function runApproveCli(runtime: Runtime, argv: string[]): Promise<void> {
  const secret = runtime.config.approvalSecret;
  if (!runtime.approvals.secretMatches(secret)) {
    throw new AppError(
      "approval_not_configured",
      "Set TESLA_APPROVAL_SECRET in the operator environment. Do not put it in the bot MCP config.",
    );
  }

  const [action, ...rest] = argv;
  switch (action) {
    case "pending": {
      const pending = await runtime.approvals.listPending();
      stdout.write(`${JSON.stringify({ pending }, null, 2)}\n`);
      return;
    }
    case "request": {
      const requestId = rest[0];
      if (!requestId) {
        throw new AppError("approval_invalid", "Usage: approve request <request_id>");
      }
      const grant = await runtime.approvals.approvePending(requestId);
      stdout.write(`${JSON.stringify({ ok: true, grant: publicGrant(grant) }, null, 2)}\n`);
      return;
    }
    case "vehicle": {
      const vin = rest[0] ?? APPROVAL_VIN;
      const grant = await runtime.approvals.grantVehicleAccess(vin);
      stdout.write(`${JSON.stringify({ ok: true, grant: publicGrant(grant) }, null, 2)}\n`);
      return;
    }
    case "command": {
      const tool = rest[0];
      const vin = rest[1] ?? OWNER_VIN;
      if (!tool) {
        throw new AppError("approval_invalid", "Usage: approve command <actuate_trunk|remote_start_drive> [vin] [--which-trunk rear|front]");
      }
      const which = flag(rest, "--which-trunk");
      const args: Record<string, unknown> = {};
      if (which) {
        args.which_trunk = which;
      }
      const grant = await runtime.approvals.grantCommand(vin, tool, args);
      stdout.write(`${JSON.stringify({ ok: true, grant: publicGrant(grant) }, null, 2)}\n`);
      return;
    }
    case "help":
    case undefined:
      stdout.write(
        [
          "tesla-fleet-mcp approve pending",
          "tesla-fleet-mcp approve request <request_id>",
          "tesla-fleet-mcp approve vehicle [vin]",
          "tesla-fleet-mcp approve command <actuate_trunk|remote_start_drive> [vin] [--which-trunk rear|front]",
          "",
        ].join("\n"),
      );
      return;
    default:
      throw new AppError("unknown_approve_command", `Unknown approve command '${action}'. Use approve help.`);
  }
}

function publicGrant(grant: { id: string; kind: string; vin: string; tool: string | null; expires_at: string }) {
  return { id: grant.id, kind: grant.kind, vin: grant.vin, tool: grant.tool, expires_at: grant.expires_at };
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}
