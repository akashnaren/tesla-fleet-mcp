const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/i;
const VIN_KEYS = new Set(["vin", "vehicle_vin", "vehiclevin"]);
const TOTAL_KEYS = new Set(["count", "total", "totalresults", "total_results", "totalcount", "total_count"]);
const DROP = Symbol("drop");

export function isVinShaped(value: string): boolean {
  return VIN_PATTERN.test(value.trim());
}

export function filterAllowlistedData(data: unknown, allowedVins: Set<string>): unknown {
  const filtered = filterValue(data, allowedVins);
  return filtered === DROP ? null : filtered;
}

function filterValue(value: unknown, allowedVins: Set<string>): unknown {
  if (typeof value === "string") {
    return isVinShaped(value) && !allowedVins.has(value.trim().toUpperCase()) ? DROP : value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => filterValue(item, allowedVins))
      .filter((item) => item !== DROP);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;
  if (objectHasDisallowedVin(record, allowedVins) || objectLooksLikeUnidentifiedVehicleRecord(record)) {
    return DROP;
  }

  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (isVinShaped(key) && !allowedVins.has(key.toUpperCase())) {
      continue;
    }
    const filtered = filterValue(child, allowedVins);
    if (filtered !== DROP) {
      next[key] = filtered;
    }
  }
  rewriteTotals(record, next);
  return next;
}

function objectHasDisallowedVin(record: Record<string, unknown>, allowedVins: Set<string>): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (!VIN_KEYS.has(key.toLowerCase()) || typeof value !== "string" || !value.trim()) {
      continue;
    }
    if (!allowedVins.has(value.trim().toUpperCase())) {
      return true;
    }
  }
  return false;
}

function objectLooksLikeUnidentifiedVehicleRecord(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record).map((key) => key.toLowerCase());
  const hasVin = keys.some((key) => VIN_KEYS.has(key));
  if (hasVin) {
    return false;
  }
  return (
    keys.includes("sessionid") ||
    keys.includes("session_id") ||
    keys.includes("contentid") ||
    keys.includes("invoiceid") ||
    keys.includes("invoice_id")
  );
}

function rewriteTotals(original: Record<string, unknown>, filtered: Record<string, unknown>): void {
  const arrayKey = ["response", "data", "results", "sessions", "history"].find((key) => Array.isArray(filtered[key]));
  const filteredCount = arrayKey && Array.isArray(filtered[arrayKey]) ? filtered[arrayKey].length : undefined;
  if (filteredCount === undefined) {
    return;
  }
  for (const key of Object.keys(original)) {
    if (TOTAL_KEYS.has(key.toLowerCase()) && typeof original[key] === "number") {
      filtered[key] = filteredCount;
    }
  }
}
