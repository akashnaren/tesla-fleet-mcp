import { redactText } from "./redact.js";

export function logInfo(message: string): void {
  process.stderr.write(`${redactText(message)}\n`);
}

export function logError(message: string): void {
  process.stderr.write(`${redactText(message)}\n`);
}
