/** Tesla Fleet API published pay-per-use rates. List and vehicle_data_cached are uncharged. */
export const FLEET_API_PRICES_USD = {
  live_vehicle_data: 0.002,
  command: 0.001,
  wake: 0.02,
} as const;

export const DEFAULT_MONTHLY_CREDIT_USD = 10;

export function estimateUsageUsd(counts: {
  live_vehicle_data: number;
  command: number;
  wake: number;
}): number {
  return (
    counts.live_vehicle_data * FLEET_API_PRICES_USD.live_vehicle_data +
    counts.command * FLEET_API_PRICES_USD.command +
    counts.wake * FLEET_API_PRICES_USD.wake
  );
}

export function roundUsd(value: number): number {
  return Math.round(value * 1000) / 1000;
}
