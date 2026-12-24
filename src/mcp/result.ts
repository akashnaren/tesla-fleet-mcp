import { AppError } from "../types.js";
import { redactSecrets, redactText } from "../redact.js";

export function jsonResult(data: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  const redacted = redactSecrets(data);
  return {
    content: [{ type: "text", text: JSON.stringify(redacted) }],
  };
}

export function errorResult(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (error instanceof AppError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            redactSecrets({
              error: error.code,
              message: redactText(error.message),
              details: error.details ?? null,
            }),
          ),
        },
      ],
    };
  }
  const message = redactText(error instanceof Error ? error.message : String(error));
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "internal_error", message }) }],
  };
}
