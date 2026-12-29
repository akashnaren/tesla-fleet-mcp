/** Tesla Fleet API published pay-per-use rates. List and vehicle_data_cached are uncharged. */
export const FLEET_API_PRICES_USD = {
  live_vehicle_data: 0.002,
  command: 0.001,
  wake: 0.02,
} as const;

export const DEFAULT_MONTHLY_CREDIT_USD = 10;
/** Tesla list price: 150,000 streaming signals per USD. */
export const STREAMING_SIGNALS_PER_USD = 150_000;
/** Hard telemetry cap: stay strictly under $2.50, 25% of the $10 monthly discount. */
export const TELEMETRY_CAP_USD = 2.5;
export const DEFAULT_SIGNAL_BUDGET = Math.ceil(TELEMETRY_CAP_USD * STREAMING_SIGNALS_PER_USD) - 1;
/** Commands, device data, and wakes share the $10 discount. The signal cap is already separate. */
export const DEFAULT_BILLING_MARGIN_USD = 0;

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
