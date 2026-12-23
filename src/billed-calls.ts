export type BilledCallKind = "live_vehicle_data" | "command" | "wake";

export function billedCallKind(path: string): BilledCallKind | undefined {
  if (path.endsWith("/vehicle_data_cached") || path.includes("/vehicle_data_cached?")) {
    return undefined;
  }
  if (path.endsWith("/vehicle_data") || path.includes("/vehicle_data?")) {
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

export function isUnchargedFleetPath(path: string): boolean {
  return path === "/api/1/vehicles" || path.endsWith("/vehicle_data_cached");
}
