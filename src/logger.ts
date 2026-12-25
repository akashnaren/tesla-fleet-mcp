import { redactText } from "./redact.js";

export function logInfo(message: string): void {
  process.stderr.write(`${redactText(message)}\n`);
}

export function logError(message: string): void {
  process.stderr.write(`${redactText(message)}\n`);
}

export function logDebug(message: string): void {
  if (process.env.TESLA_DEBUG !== "1" && process.env.TESLA_DEBUG !== "true") {
    return;
  }
  process.stderr.write(`${redactText(message)}\n`);
}
