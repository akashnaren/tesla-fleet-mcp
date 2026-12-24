import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeFileAtomic(path: string, payload: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w", mode);
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, path);
    await chmod(path, mode);
    await syncDirectory(dirname(path));
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function readJsonFile<T>(path: string): Promise<{ ok: true; value: T } | { ok: false; missing: boolean }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, missing: true };
    }
    return { ok: false, missing: false };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    await quarantineCorruptFile(path);
    return { ok: false, missing: false };
  }
}

export async function quarantineCorruptFile(path: string): Promise<void> {
  const quarantined = `${path}.corrupt.${Date.now()}`;
  try {
    await rename(path, quarantined);
  } catch {
    // Leave the unreadable file in place if rename fails; callers start from empty state.
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } catch {
    // Some filesystems reject directory fsync; the file fsync + rename still holds.
  } finally {
    await handle.close();
  }
}
