import { AppError, type VehicleSummary } from "./types.js";

export const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/i;

export function isVin(value: string): boolean {
  return VIN_PATTERN.test(value.trim());
}

export function assertVin(value: string, field = "vin"): string {
  const vin = value.trim().toUpperCase();
  if (!isVin(vin)) {
    throw new AppError("invalid_vin", `${field} must be a 17-character VIN.`);
  }
  return vin;
}

export function toVehicleSummary(raw: Record<string, unknown>): VehicleSummary {
  return {
    id: String(raw.id ?? ""),
    vehicle_id: String(raw.vehicle_id ?? ""),
    vin: String(raw.vin ?? ""),
    display_name: String(raw.display_name ?? ""),
    state: String(raw.state ?? ""),
    access_type: raw.access_type == null ? null : String(raw.access_type),
    api_version: typeof raw.api_version === "number" ? raw.api_version : null,
  };
}

export function selectVehicle(
  vehicles: VehicleSummary[],
  selector: string | undefined,
  defaultVehicle: string | undefined,
): VehicleSummary {
  const query = selector?.trim() || defaultVehicle?.trim();
  if (!query) {
    if (vehicles.length === 1 && vehicles[0]) {
      return vehicles[0];
    }
    throw new AppError(
      "vehicle_required",
      "Specify vehicle as a VIN or display name, or set TESLA_DEFAULT_VEHICLE. Multiple vehicles are available.",
      { vehicles: vehicles.map((vehicle) => vehicle.display_name || vehicle.vin) },
    );
  }

  const vinMatch = vehicles.find((vehicle) => vehicle.vin.toUpperCase() === query.toUpperCase());
  if (vinMatch) {
    return vinMatch;
  }
  if (VIN_PATTERN.test(query)) {
    throw new AppError("vehicle_not_found", `No vehicle found with VIN ${query.toUpperCase()}.`);
  }

  const lowered = query.toLowerCase();
  const exact = vehicles.filter((vehicle) => vehicle.display_name.toLowerCase() === lowered);
  if (exact.length === 1 && exact[0]) {
    return exact[0];
  }
  if (exact.length > 1) {
    throw ambiguous(query, exact);
  }

  const partial = vehicles.filter((vehicle) => vehicle.display_name.toLowerCase().includes(lowered));
  if (partial.length === 1 && partial[0]) {
    return partial[0];
  }
  if (partial.length > 1) {
    throw ambiguous(query, partial);
  }

  throw new AppError(
    "vehicle_not_found",
    `No vehicle matched '${query}'. Use a VIN or display name such as "2023 Model Y".`,
    { vehicles: vehicles.map((vehicle) => ({ vin: vehicle.vin, display_name: vehicle.display_name })) },
  );
}

function ambiguous(query: string, matches: VehicleSummary[]): AppError {
  return new AppError(
    "vehicle_ambiguous",
    `Vehicle selector '${query}' matched multiple vehicles. Pass a VIN or a more specific display name.`,
    {
      matches: matches.map((vehicle) => ({
        vin: vehicle.vin,
        display_name: vehicle.display_name,
      })),
    },
  );
}
