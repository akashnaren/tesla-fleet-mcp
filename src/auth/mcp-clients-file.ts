import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError, type McpClientProfile } from "../types.js";
import { parseMcpClientsJson, serializeMcpClientProfiles, tokensEqual } from "./mcp-clients.js";

const FILE_MODE = 0o600;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 5_000;

export function generateClientToken(): string {
  return randomBytes(32).toString("base64url");
}

export function redactClientToken(token: string): string {
  if (token.length <= 8) {
    return "[REDACTED]";
  }
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export async function readMcpClientsFile(path: string, options: { requirePrivateMode?: boolean } = {}): Promise<McpClientProfile[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw new AppError("mcp_auth_tokens_file_unreadable", "Unable to read MCP_AUTH_TOKENS_FILE.");
  }
  if (options.requirePrivateMode) {
    await assertPrivateMode(path);
  }
  if (!raw.trim()) {
    return [];
  }
  return parseMcpClientsJson(raw);
}

export async function updateMcpClientsFile(
  path: string,
  mutate: (clients: McpClientProfile[]) => McpClientProfile[],
): Promise<McpClientProfile[]> {
  return withFileLock(path, async () => {
    const current = await readExistingForUpdate(path);
    const next = mutate(current);
    assertUniqueClients(next);
    await writeAtomicPrivate(path, serializeMcpClientProfiles(next));
    return next;
  });
}

export function assertUniqueClients(clients: McpClientProfile[]): void {
  for (let i = 0; i < clients.length; i += 1) {
    const left = clients[i];
    if (!left) {
      continue;
    }
    for (let j = i + 1; j < clients.length; j += 1) {
      const right = clients[j];
      if (!right) {
        continue;
      }
      if (left.id === right.id) {
        throw new AppError("duplicate_mcp_client_id", `Duplicate MCP client id '${left.id}'.`);
      }
      if (tokensEqual(left.token, right.token)) {
        throw new AppError("duplicate_mcp_auth_token", "Each MCP bearer token must be unique.");
      }
    }
  }
}

async function readExistingForUpdate(path: string): Promise<McpClientProfile[]> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw new AppError("mcp_auth_tokens_file_unreadable", "Unable to read MCP_AUTH_TOKENS_FILE.");
  }
  await assertPrivateMode(path);
  return readMcpClientsFile(path);
}

async function assertPrivateMode(path: string): Promise<void> {
  const info = await stat(path);
  if ((info.mode & 0o077) !== 0) {
    throw new AppError(
      "mcp_auth_tokens_file_permissions",
      "MCP_AUTH_TOKENS_FILE must be mode 0600 so group and other users cannot read bearer tokens.",
    );
  }
}

async function writeAtomicPrivate(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w", FILE_MODE);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, path);
    await chmod(path, FILE_MODE);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const started = Date.now();
  while (true) {
    try {
      const handle = await open(lockPath, "wx", FILE_MODE);
      try {
        return await fn();
      } finally {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new AppError("mcp_auth_tokens_file_busy", "Timed out waiting for the MCP clients file lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}
