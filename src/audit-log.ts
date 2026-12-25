import { readFile } from "node:fs/promises";
import { getClientContext } from "./client-context.js";
import { writeFileAtomic } from "./atomic-json.js";
import { redactText } from "./redact.js";

export interface AuditEntry {
  timestamp: string;
  client_id: string;
  tool: string;
  vin_suffix: string;
  outcome: "ok" | "error" | "skipped" | "blocked";
  error_code: string | null;
}

export interface AuditRecordInput {
  client_id?: string;
  tool: string;
  vin?: string;
  outcome: AuditEntry["outcome"];
  error_code?: string | null;
}

const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_ENTRIES = 2_000;

export class AuditLog {
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private entries: AuditEntry[] = [];

  constructor(
    private readonly path: string | undefined,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    if (!this.path) {
      return;
    }
    try {
      const raw = await readFile(this.path, "utf8");
      this.entries = parseAuditLines(raw).slice(-this.maxEntries);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.entries = [];
      }
    }
  }

  async record(input: AuditRecordInput): Promise<void> {
    await this.load();
    const client = getClientContext();
    const entry: AuditEntry = {
      timestamp: this.now().toISOString(),
      client_id: sanitizeId(input.client_id ?? client?.id ?? "stdio"),
      tool: sanitizeId(input.tool),
      vin_suffix: vinSuffix(input.vin),
      outcome: input.outcome,
      error_code: input.error_code ? sanitizeId(input.error_code) : null,
    };
    this.entries.push(entry);
    this.rotate();
    this.schedulePersist();
  }

  async listForCaller(limit = 50): Promise<{ entries: AuditEntry[]; scoped: "own" | "all" }> {
    await this.load();
    const bounded = Math.min(200, Math.max(1, Math.floor(limit)));
    const client = getClientContext();
    const admin = isAuditAdmin(client);
    const visible = admin ? this.entries : this.entries.filter((entry) => entry.client_id === (client?.id ?? "stdio"));
    return {
      entries: visible.slice(-bounded),
      scoped: admin ? "all" : "own",
    };
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (this.dirty) {
      await this.persist();
    }
    await this.writeChain;
  }

  private schedulePersist(): void {
    if (!this.path) {
      return;
    }
    this.dirty = true;
    if (this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persist();
    }, 25);
    this.persistTimer.unref();
  }

  private rotate(): void {
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    while (serializedBytes(this.entries) > this.maxBytes && this.entries.length > 1) {
      this.entries.shift();
    }
  }

  private async persist(): Promise<void> {
    if (!this.path) {
      return;
    }
    this.dirty = false;
    const snapshot = serializeEntries(this.entries);
    const run = this.writeChain.then(() => writeFileAtomic(this.path!, snapshot));
    this.writeChain = run.catch(() => undefined);
    await run;
    if (this.dirty) {
      await this.persist();
    }
  }
}

export function isAuditAdmin(client: ReturnType<typeof getClientContext>): boolean {
  if (!client) {
    return true;
  }
  if (client.id === "default") {
    return true;
  }
  return !(
    client.readOnly === true ||
    Boolean(client.allowedVehicles?.length) ||
    Boolean(client.blockedCommands?.length) ||
    client.liveReadDailyCap !== undefined
  );
}

function parseAuditLines(raw: string): AuditEntry[] {
  const entries: AuditEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as Partial<AuditEntry>;
      if (
        typeof parsed.timestamp === "string" &&
        typeof parsed.client_id === "string" &&
        typeof parsed.tool === "string" &&
        typeof parsed.vin_suffix === "string" &&
        (parsed.outcome === "ok" || parsed.outcome === "error" || parsed.outcome === "skipped" || parsed.outcome === "blocked")
      ) {
        entries.push({
          timestamp: parsed.timestamp,
          client_id: parsed.client_id,
          tool: parsed.tool,
          vin_suffix: parsed.vin_suffix,
          outcome: parsed.outcome,
          error_code: typeof parsed.error_code === "string" ? parsed.error_code : null,
        });
      }
    } catch {
      // Skip truncated trailing lines after a crash.
    }
  }
  return entries;
}

function serializeEntries(entries: AuditEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length > 0 ? "\n" : "");
}

function serializedBytes(entries: AuditEntry[]): number {
  return Buffer.byteLength(serializeEntries(entries));
}

function vinSuffix(vin: string | undefined): string {
  const trimmed = vin?.trim().toUpperCase() ?? "";
  return trimmed.length >= 4 ? trimmed.slice(-4) : "none";
}

function sanitizeId(value: string): string {
  return redactText(value).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 64) || "unknown";
}
