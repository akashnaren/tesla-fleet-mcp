import { getClientContext } from "./client-context.js";
import { snapshotDataIsFresh } from "./freshness.js";
import { assertVehicleDataEndpointsSafe, stripVehicleLocation } from "./location-guard.js";
import type { Runtime } from "./runtime.js";
import { serveSnapshot, snapshotFromCachedResponse, type ServedSnapshot } from "./snapshot-store.js";
import { compactVehicleData } from "./compact-vehicle-data.js";
import { withLabeledUnits } from "./units.js";
import { AppError, type VehicleSummary } from "./types.js";

export async function fetchOnDemandVehicleData(
  runtime: Runtime,
  vehicle: VehicleSummary,
  endpoints?: string,
  options: { raw?: boolean } = {},
): Promise<unknown> {
  assertVehicleDataEndpointsSafe(endpoints);
  if (vehicle.state !== "online") {
    return cachedFallback(runtime, vehicle, "offline");
  }
  const quota = liveReadQuota();
  if (!(await runtime.usage.tryReserveLiveRead(quota.clientId, quota.clientCap))) {
    return cachedFallback(runtime, vehicle, "daily_cap");
  }
  try {
    const data = await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vehicle.vin)}/vehicle_data`, {
      endpoints,
    });
    runtime.client.updateVehicleState(vehicle.vin, "online");
    const stripped = stripVehicleLocation(data);
    return options.raw === true ? stripped : withLabeledUnits(compactVehicleData(stripped));
  } catch (error) {
    await runtime.usage.releaseLiveRead(quota.clientId);
    throw error;
  }
}

export async function fetchVehicleLocation(runtime: Runtime, vehicle: VehicleSummary): Promise<unknown> {
  if (vehicle.state !== "online") {
    throw new AppError(
      "vehicle_offline",
      "Location is only available from a live vehicle_data read while the car is online. The poller never wakes a car.",
    );
  }
  const quota = liveReadQuota();
  if (!(await runtime.usage.tryReserveLiveRead(quota.clientId, quota.clientCap))) {
    throw new AppError(
      "live_read_cap",
      "Daily on-demand live vehicle_data cap has been reached. Location is not present in cached snapshots.",
      { ...(await runtime.usage.snapshot()) },
    );
  }
  try {
    const data = await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vehicle.vin)}/vehicle_data`, {
      endpoints: "location_data",
    });
    runtime.client.updateVehicleState(vehicle.vin, "online");
    return {
      location_sharing_icon: true,
      note: "A live location_data read shows a location-sharing icon on the car.",
      data,
    };
  } catch (error) {
    await runtime.usage.releaseLiveRead(quota.clientId);
    throw error;
  }
}

export async function fetchCachedVehicleData(runtime: Runtime, vehicle: VehicleSummary): Promise<ServedSnapshot> {
  const data = await runtime.client.getCachedVehicleData(vehicle.vin);
  const snapshot = snapshotFromCachedResponse(vehicle, data, new Date());
  runtime.snapshots.set(snapshot);
  return serveSnapshot(snapshot, runtime.config, new Date());
}

export async function ensureFreshSnapshot(
  runtime: Runtime,
  vehicle: VehicleSummary,
  options: { allowLive?: boolean } = {},
): Promise<ServedSnapshot> {
  const now = new Date();
  const existing = runtime.snapshots.serve(vehicle.vin, runtime.config, now);
  if (existing && snapshotDataIsFresh(existing, runtime.config, now) && !existing.error) {
    return existing;
  }
  try {
    const cached = await fetchCachedVehicleData(runtime, vehicle);
    if (snapshotDataIsFresh(cached, runtime.config, new Date()) || !options.allowLive) {
      return cached;
    }
  } catch (error) {
    if (!options.allowLive) {
      throw error;
    }
  }
  const quota = liveReadQuota();
  if (options.allowLive && vehicle.state === "online" && (await runtime.usage.tryReserveLiveRead(quota.clientId, quota.clientCap))) {
    try {
      const data = await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vehicle.vin)}/vehicle_data`, {
        endpoints: "charge_state;climate_state;closures_state;gui_settings;vehicle_state",
      });
      runtime.client.updateVehicleState(vehicle.vin, "online");
      const snapshot = snapshotFromCachedResponse(vehicle, stripVehicleLocation(data), new Date());
      runtime.snapshots.set(snapshot);
      return serveSnapshot(snapshot, runtime.config, new Date());
    } catch (error) {
      await runtime.usage.releaseLiveRead(quota.clientId);
      const fallback = runtime.snapshots.serve(vehicle.vin, runtime.config);
      if (fallback) {
        return fallback;
      }
      throw error;
    }
  }
  const served = runtime.snapshots.serve(vehicle.vin, runtime.config);
  if (served) {
    return served;
  }
  return fetchCachedVehicleData(runtime, vehicle);
}

function liveReadQuota(): { clientId: string | undefined; clientCap: number | undefined } {
  const client = getClientContext();
  return { clientId: client?.id, clientCap: client?.liveReadDailyCap };
}

async function cachedFallback(
  runtime: Runtime,
  vehicle: VehicleSummary,
  reason: "offline" | "daily_cap",
): Promise<unknown> {
  const existing = runtime.snapshots.serve(vehicle.vin, runtime.config);
  if (existing && snapshotDataIsFresh(existing, runtime.config, new Date()) && !existing.error) {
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
