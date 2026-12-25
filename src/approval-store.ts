import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readJsonFile, writeFileAtomic } from "./atomic-json.js";
import { logInfo } from "./logger.js";
import { AppError } from "./types.js";
import {
  APPROVAL_VIN,
  COMMAND_GRANT_TTL_MS,
  MIN_APPROVAL_SECRET_LENGTH,
  OWNER_VIN,
  PENDING_TTL_MS,
  VEHICLE_ACCESS_MAX_TTL_MS,
  VEHICLE_ACCESS_TTL_MS,
  isOneTimeCommand,
  normalizeVin,
  vinRole,
  vinSuffix,
} from "./vehicle-policy.js";

export type GrantKind = "vehicle_access" | "command";

export interface ApprovalGrant {
  id: string;
  kind: GrantKind;
  vin: string;
  tool: string | null;
  args_hash: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface PendingApproval {
  id: string;
  kind: GrantKind;
  vin: string;
  tool: string | null;
  args_hash: string | null;
  created_at: string;
  expires_at: string;
}

interface ApprovalFile {
  grants: ApprovalGrant[];
  pending: PendingApproval[];
}

const IGNORED_ARG_KEYS = new Set(["vehicle", "confirm", "verify"]);

export class ApprovalStore {
  private grants: ApprovalGrant[] = [];
  private pending: PendingApproval[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string | undefined,
    private readonly secret: string | undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  configured(): boolean {
    return Boolean(this.secret && this.secret.length >= MIN_APPROVAL_SECRET_LENGTH);
  }

  secretMatches(candidate: string | undefined): boolean {
    if (!this.configured() || !candidate) {
      return false;
    }
    const expected = sha256(this.secret!);
    const actual = sha256(candidate);
    return timingSafeEqual(expected, actual);
  }

  canRead(vin: string): boolean {
    const role = vinRole(vin);
    switch (role) {
      case "owner":
        return true;
      case "approval":
        return this.hasVehicleAccess(vin);
      case "unknown":
        return false;
      default: {
        const exhaustive: never = role;
        throw new AppError("invalid_vin_role", `Unhandled VIN role: ${String(exhaustive)}`);
      }
    }
  }

  async assertReadable(vin: string, tool: string): Promise<void> {
    await this.reload();
    this.prune();
    const normalized = normalizeVin(vin);
    const role = vinRole(normalized);
    switch (role) {
      case "owner":
        return;
      case "unknown":
        throw new AppError("vehicle_not_allowed", `Vehicle ${normalized} is outside the configured vehicle policy.`);
      case "approval":
        if (this.hasVehicleAccess(normalized)) {
          logInfo(`approval use kind=vehicle_access vin_suffix=${vinSuffix(normalized)} tool=${tool}`);
          return;
        }
        throw await this.deny(normalized, "vehicle_access", tool, null);
      default: {
        const exhaustive: never = role;
        throw new AppError("invalid_vin_role", `Unhandled VIN role: ${String(exhaustive)}`);
      }
    }
  }

  async assertCommand(vin: string, tool: string, args: Record<string, unknown>): Promise<void> {
    await this.reload();
    this.prune();
    const normalized = normalizeVin(vin);
    const role = vinRole(normalized);
    if (role === "unknown") {
      throw new AppError("vehicle_not_allowed", `Vehicle ${normalized} is outside the configured vehicle policy.`);
    }
    if (isOneTimeCommand(tool)) {
      const argsHash = commandArgsHash(tool, args);
      if (await this.consumeCommandGrant(normalized, tool, argsHash)) {
        logInfo(`approval use kind=command vin_suffix=${vinSuffix(normalized)} tool=${tool}`);
        return;
      }
      throw await this.deny(normalized, "command", tool, argsHash);
    }
    if (role === "owner") {
      return;
    }
    if (this.hasVehicleAccess(normalized)) {
      logInfo(`approval use kind=vehicle_access vin_suffix=${vinSuffix(normalized)} tool=${tool}`);
      return;
    }
    throw await this.deny(normalized, "vehicle_access", tool, null);
  }

  async grantVehicleAccess(vin: string, ttlMs = VEHICLE_ACCESS_TTL_MS): Promise<ApprovalGrant> {
    this.assertConfigured();
    await this.reload();
    this.prune();
    const normalized = this.requireApprovalVin(vin);
    const ttl = boundTtl(ttlMs, VEHICLE_ACCESS_TTL_MS, VEHICLE_ACCESS_MAX_TTL_MS);
    const grant = this.pushGrant("vehicle_access", normalized, null, null, ttl);
    this.dropMatchingPending("vehicle_access", normalized, null, null);
    await this.persist();
    logInfo(`approval grant kind=vehicle_access vin_suffix=${vinSuffix(normalized)} ttl_ms=${ttl}`);
    return grant;
  }

  async grantCommand(vin: string, tool: string, args: Record<string, unknown> = {}): Promise<ApprovalGrant> {
    this.assertConfigured();
    await this.reload();
    this.prune();
    const normalized = this.requireKnownVin(vin);
    const name = tool.trim().toLowerCase();
    if (!isOneTimeCommand(name)) {
      throw new AppError("approval_invalid", "Command grants are only for actuate_trunk and remote_start_drive.");
    }
    const argsHash = commandArgsHash(name, args);
    const grant = this.pushGrant("command", normalized, name, argsHash, COMMAND_GRANT_TTL_MS);
    this.dropMatchingPending("command", normalized, name, argsHash);
    await this.persist();
    logInfo(`approval grant kind=command vin_suffix=${vinSuffix(normalized)} tool=${name}`);
    return grant;
  }

  async approvePending(requestId: string): Promise<ApprovalGrant> {
    this.assertConfigured();
    await this.reload();
    this.prune();
    const pending = this.pending.find((item) => item.id === requestId);
    if (!pending) {
      throw new AppError("approval_not_found", "No pending approval matches that request id.");
    }
    this.pending = this.pending.filter((item) => item.id !== requestId);
    if (pending.kind === "vehicle_access") {
      const grant = this.pushGrant("vehicle_access", pending.vin, null, null, VEHICLE_ACCESS_TTL_MS);
      await this.persist();
      logInfo(`approval grant kind=vehicle_access vin_suffix=${vinSuffix(pending.vin)} ttl_ms=${VEHICLE_ACCESS_TTL_MS}`);
      return grant;
    }
    if (!pending.tool || !pending.args_hash) {
      throw new AppError("approval_invalid", "Pending command approval is missing tool binding.");
    }
    const grant = this.pushGrant("command", pending.vin, pending.tool, pending.args_hash, COMMAND_GRANT_TTL_MS);
    await this.persist();
    logInfo(`approval grant kind=command vin_suffix=${vinSuffix(pending.vin)} tool=${pending.tool}`);
    return grant;
  }

  async listPending(): Promise<PendingApproval[]> {
    await this.reload();
    this.prune();
    return this.pending.map((item) => ({ ...item }));
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private hasVehicleAccess(vin: string): boolean {
    const normalized = normalizeVin(vin);
    const now = this.now().getTime();
    return this.grants.some(
      (grant) =>
        grant.kind === "vehicle_access" &&
        grant.vin === normalized &&
        grant.consumed_at === null &&
        Date.parse(grant.expires_at) > now,
    );
  }

  private async consumeCommandGrant(vin: string, tool: string, argsHash: string): Promise<boolean> {
    const now = this.now().getTime();
    const grant = this.grants.find(
      (item) =>
        item.kind === "command" &&
        item.vin === vin &&
        item.tool === tool &&
        item.args_hash === argsHash &&
        item.consumed_at === null &&
        Date.parse(item.expires_at) > now,
    );
    if (!grant) {
      return false;
    }
    grant.consumed_at = this.now().toISOString();
    await this.persist();
    return true;
  }

  private async deny(
    vin: string,
    kind: GrantKind,
    tool: string,
    argsHash: string | null,
  ): Promise<AppError> {
    if (!this.configured()) {
      return new AppError(
        "approval_not_configured",
        "This action needs Akash's approval, and TESLA_APPROVAL_SECRET is not configured.",
      );
    }
    const pending = await this.ensurePending(kind, vin, tool, argsHash);
    const scope =
      kind === "command"
        ? `one-time ${tool} on ${vin}`
        : `15-minute access to ${vin}`;
    return new AppError(
      "approval_required",
      `Akash must approve ${scope} from /approve. confirm:true and chat yes are not approval.`,
      {
        request_id: pending.id,
        kind,
        vin,
        tool,
        approve_path: "/approve",
      },
    );
  }

  private async ensurePending(
    kind: GrantKind,
    vin: string,
    tool: string,
    argsHash: string | null,
  ): Promise<PendingApproval> {
    const existing = this.pending.find(
      (item) =>
        item.kind === kind &&
        item.vin === vin &&
        item.tool === (kind === "command" ? tool : null) &&
        item.args_hash === argsHash,
    );
    if (existing) {
      return existing;
    }
    const created = this.now();
    const pending: PendingApproval = {
      id: randomBytes(8).toString("hex"),
      kind,
      vin,
      tool: kind === "command" ? tool : null,
      args_hash: argsHash,
      created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + PENDING_TTL_MS).toISOString(),
    };
    this.pending.push(pending);
    await this.persist();
    logInfo(`approval pending kind=${kind} vin_suffix=${vinSuffix(vin)} tool=${tool} request_id=${pending.id}`);
    return pending;
  }

  private pushGrant(
    kind: GrantKind,
    vin: string,
    tool: string | null,
    argsHash: string | null,
    ttlMs: number,
  ): ApprovalGrant {
    const created = this.now();
    const grant: ApprovalGrant = {
      id: randomBytes(8).toString("hex"),
      kind,
      vin,
      tool,
      args_hash: argsHash,
      created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + ttlMs).toISOString(),
      consumed_at: null,
    };
    this.grants.push(grant);
    return grant;
  }

  private dropMatchingPending(
    kind: GrantKind,
    vin: string,
    tool: string | null,
    argsHash: string | null,
  ): void {
    this.pending = this.pending.filter(
      (item) => !(item.kind === kind && item.vin === vin && item.tool === tool && item.args_hash === argsHash),
    );
  }

  private requireApprovalVin(vin: string): string {
    const normalized = normalizeVin(vin);
    if (normalized !== APPROVAL_VIN) {
      throw new AppError("approval_invalid", `Vehicle access grants are only for ${APPROVAL_VIN}.`);
    }
    return normalized;
  }

  private requireKnownVin(vin: string): string {
    const normalized = normalizeVin(vin);
    if (normalized !== OWNER_VIN && normalized !== APPROVAL_VIN) {
      throw new AppError("vehicle_not_allowed", `Vehicle ${normalized} is outside the configured vehicle policy.`);
    }
    return normalized;
  }

  private assertConfigured(): void {
    if (!this.configured()) {
      throw new AppError("approval_not_configured", "TESLA_APPROVAL_SECRET is not configured.");
    }
  }

  private prune(): void {
    const now = this.now().getTime();
    this.pending = this.pending.filter((item) => Date.parse(item.expires_at) > now);
    this.grants = this.grants.filter((grant) => {
      if (Date.parse(grant.expires_at) <= now) {
        return false;
      }
      if (grant.kind === "command" && grant.consumed_at) {
        return Date.parse(grant.consumed_at) > now - COMMAND_GRANT_TTL_MS;
      }
      return true;
    });
  }

  private async reload(): Promise<void> {
    if (!this.path) {
      return;
    }
    const loaded = await readJsonFile<ApprovalFile>(this.path);
    if (!loaded.ok) {
      if (!loaded.missing) {
        this.grants = [];
        this.pending = [];
      }
      return;
    }
    this.grants = Array.isArray(loaded.value.grants) ? loaded.value.grants.filter(isGrant) : [];
    this.pending = Array.isArray(loaded.value.pending) ? loaded.value.pending.filter(isPending) : [];
  }

  private async persist(): Promise<void> {
    if (!this.path) {
      return;
    }
    const payload = JSON.stringify({ grants: this.grants, pending: this.pending }, null, 2) + "\n";
    const run = this.writeChain.then(() => writeFileAtomic(this.path!, payload));
    this.writeChain = run.catch(() => undefined);
    await run;
  }
}

export function commandArgsHash(tool: string, args: Record<string, unknown>): string {
  const cleaned: Record<string, unknown> = { tool: tool.trim().toLowerCase() };
  for (const key of Object.keys(args).sort()) {
    if (IGNORED_ARG_KEYS.has(key) || args[key] === undefined) {
      continue;
    }
    cleaned[key] = args[key];
  }
  return createHash("sha256").update(JSON.stringify(cleaned)).digest("hex");
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function boundTtl(value: number, fallback: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

function isGrant(value: unknown): value is ApprovalGrant {
  if (!value || typeof value !== "object") {
    return false;
  }
  const grant = value as Partial<ApprovalGrant>;
  return (
    typeof grant.id === "string" &&
    (grant.kind === "vehicle_access" || grant.kind === "command") &&
    typeof grant.vin === "string" &&
    typeof grant.created_at === "string" &&
    typeof grant.expires_at === "string"
  );
}

function isPending(value: unknown): value is PendingApproval {
  if (!value || typeof value !== "object") {
    return false;
  }
  const pending = value as Partial<PendingApproval>;
  return (
    typeof pending.id === "string" &&
    (pending.kind === "vehicle_access" || pending.kind === "command") &&
    typeof pending.vin === "string" &&
    typeof pending.created_at === "string" &&
    typeof pending.expires_at === "string"
  );
}
