import { AppError, type TeslaRegion } from "./types.js";

export const FLEET_API_BASES: Record<TeslaRegion, string> = {
  na: "https://fleet-api.prd.na.vn.cloud.tesla.com",
  eu: "https://fleet-api.prd.eu.vn.cloud.tesla.com",
  cn: "https://fleet-api.prd.cn.vn.cloud.tesla.cn",
};

export const AUTH_BASE = "https://fleet-auth.prd.vn.cloud.tesla.com";
export const AUTHORIZE_URL = "https://auth.tesla.com/oauth2/v3/authorize";

export function parseRegion(value: string | undefined): TeslaRegion {
  const region = (value ?? "na").toLowerCase();
  switch (region) {
    case "na":
    case "eu":
    case "cn":
      return region;
    default:
      throw new AppError("invalid_region", `TESLA_REGION must be na, eu, or cn. Got: ${value}`);
  }
}

export function fleetApiBaseFor(region: TeslaRegion, override?: string): string {
  return override?.replace(/\/$/, "") || FLEET_API_BASES[region];
}
