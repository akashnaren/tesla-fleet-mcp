import { AppError } from "../types.js";
import { redactSecrets, redactText } from "../redact.js";

export function jsonResult(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(redactSecrets(data), null, 2) }],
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
            null,
            2,
          ),
        },
      ],
    };
  }
  const message = redactText(error instanceof Error ? error.message : String(error));
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "internal_error", message }, null, 2) }],
  };
}
