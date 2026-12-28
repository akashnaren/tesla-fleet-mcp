import { statSync } from "node:fs";
import { logError } from "./logger.js";

export function warnIfLooseSecretFile(path: string | undefined, label: string): void {
  if (!path || process.platform === "win32") {
    return;
  }
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      logError(`${label} ${path} permissions are ${mode.toString(8)}; expected 0600.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logError(`Unable to check ${label} permissions.`);
    }
  }
}
