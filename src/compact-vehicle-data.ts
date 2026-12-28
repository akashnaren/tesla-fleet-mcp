const DROP_KEYS = new Set(["api_version"]);

export function compactVehicleData(value: unknown): unknown {
  return compactValue(value);
}

function compactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => compactValue(item)).filter((item) => !isEmpty(item));
    return items;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (DROP_KEYS.has(key) || nested === null || nested === undefined || nested === "") {
      continue;
    }
    const compacted = compactValue(nested);
    if (isEmpty(compacted)) {
      continue;
    }
    output[key] = compacted;
  }
  return output;
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length === 0;
  }
  return false;
}
