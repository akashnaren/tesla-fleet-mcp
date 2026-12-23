import { assertVehicleDataEndpointsSafe, stripVehicleLocation } from "./location-guard.js";
import type { Runtime } from "./runtime.js";
import { serveSnapshot, snapshotFromCachedResponse } from "./snapshot-store.js";
import { AppError, type VehicleSummary } from "./types.js";

export async function fetchOnDemandVehicleData(
  runtime: Runtime,
  vehicle: VehicleSummary,
  endpoints?: string,
): Promise<unknown> {
  assertVehicleDataEndpointsSafe(endpoints);
  if (vehicle.state !== "online") {
    return cachedFallback(runtime, vehicle, "offline");
  }
  if (!(await runtime.usage.tryReserveLiveRead())) {
    return cachedFallback(runtime, vehicle, "daily_cap");
  }
  const data = await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vehicle.vin)}/vehicle_data`, {
    endpoints,
  });
  return stripVehicleLocation(data);
}

export async function fetchVehicleLocation(runtime: Runtime, vehicle: VehicleSummary): Promise<unknown> {
  if (vehicle.state !== "online") {
    throw new AppError(
      "vehicle_offline",
      "Location is only available from a live vehicle_data read while the car is online. The poller never wakes a car.",
    );
  }
  if (!(await runtime.usage.tryReserveLiveRead())) {
    throw new AppError(
      "live_read_cap",
      "Daily on-demand live vehicle_data cap has been reached. Location is not present in cached snapshots.",
      { ...(await runtime.usage.snapshot()) },
    );
  }
  const data = await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vehicle.vin)}/vehicle_data`, {
    endpoints: "location_data",
  });
  return {
    location_sharing_icon: true,
    note: "A live location_data read shows a location-sharing icon on the car.",
    data,
  };
}

export async function fetchCachedVehicleData(runtime: Runtime, vehicle: VehicleSummary): Promise<unknown> {
  const data = await runtime.client.getCachedVehicleData(vehicle.vin);
  const snapshot = snapshotFromCachedResponse(vehicle, data, new Date());
  runtime.snapshots.set(snapshot);
  return {
    ...serveSnapshot(snapshot, runtime.config, new Date()),
    raw: stripVehicleLocation(data),
  };
}

async function cachedFallback(
  runtime: Runtime,
  vehicle: VehicleSummary,
  reason: "offline" | "daily_cap",
): Promise<unknown> {
  const existing = runtime.snapshots.serve(vehicle.vin, runtime.config);
  if (existing) {
    return {
      source: "cached_snapshot",
      live_skipped_reason: reason,
      snapshot: existing,
    };
  }
  const cached = await fetchCachedVehicleData(runtime, vehicle);
  return {
    source: "vehicle_data_cached",
    live_skipped_reason: reason,
    snapshot: stripVehicleLocation(cached),
  };
}
