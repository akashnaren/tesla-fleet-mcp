export type BilledCallKind = "live_vehicle_data" | "command" | "wake";

export function billedCallKind(path: string): BilledCallKind | undefined {
  if (path.endsWith("/vehicle_data_cached") || path.includes("/vehicle_data_cached?")) {
    return undefined;
  }
  // Tesla bills nearby_charging_sites as device data, the same rate as a live vehicle_data read.
  if (path.endsWith("/vehicle_data") || path.includes("/vehicle_data?") || path.endsWith("/nearby_charging_sites")) {
    return "live_vehicle_data";
  }
  if (path.endsWith("/wake_up")) {
    return "wake";
  }
  if (path.includes("/command/")) {
    return "command";
  }
  return undefined;
}
