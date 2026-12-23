import { AppError } from "./types.js";

const LOCATION_ENDPOINT_NAMES = new Set(["locationdata", "location", "drivestate", "drive"]);

const LOCATION_KEYS = new Set([
  "latitude",
  "longitude",
  "heading",
  "gpsasof",
  "nativelatitude",
  "nativelongitude",
  "nativetype",
  "nativelongitudeestimated",
  "activeroutelatitude",
  "activeroutelongitude",
]);

export function endpointsRequestLocation(endpoints: string | undefined): boolean {
  if (endpoints === undefined) {
    return false;
  }
  const parts = endpoints
    .split(/[;,]/)
    .map((part) => normalizeEndpoint(part))
    .filter(Boolean);
  return parts.some((part) => LOCATION_ENDPOINT_NAMES.has(part) || part.includes("location"));
}

export function assertVehicleDataEndpointsSafe(endpoints: string | undefined): void {
  if (!endpointsRequestLocation(endpoints)) {
    return;
  }
  throw new AppError(
    "location_endpoint_forbidden",
    "Live location is only available through get_vehicle_location, on demand, while the car is online. get_vehicle_data cannot request location_data or drive_state.",
  );
}

export function stripVehicleLocation(data: unknown): unknown {
  return stripValue(data);
}

function stripValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripValue(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    const normalized = normalizeEndpoint(key);
    if (normalized === "drivestate" || normalized === "locationdata" || LOCATION_KEYS.has(normalized)) {
      continue;
    }
    next[key] = stripValue(child);
  }
  return next;
}

function normalizeEndpoint(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]/g, "");
}
