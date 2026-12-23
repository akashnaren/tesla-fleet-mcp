import type { OAuthClient } from "../auth/oauth.js";
import { tokenExpiryIso } from "../auth/token-store.js";
import { effectiveDefaultVehicle, hasVehicleAllowlist, vehicleAllowed } from "../client-context.js";
import { configHealth } from "../config.js";
import { AppError, type AppConfig, type VehicleSummary } from "../types.js";
import { filterAllowlistedData } from "../vehicle-allowlist.js";
import { selectVehicle, toVehicleSummary } from "../vehicle-selector.js";
import type { TeslaHttp, TeslaResponse } from "./http.js";

const SIGNING_HINTS = [
  "vehicle_command_protocol",
  "unsigned",
  "command protocol",
  "signed command",
  "must be signed",
];

export class TeslaClient {
  constructor(
    readonly config: AppConfig,
    private readonly oauth: OAuthClient,
    private readonly http: TeslaHttp,
  ) {}

  async listVehicles(): Promise<VehicleSummary[]> {
    const data = await this.fleetGet("/api/1/vehicles");
    const response = extractResponse(data);
    const list = Array.isArray(response) ? response : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => toVehicleSummary(item))
      .filter((vehicle) => vehicleAllowed(vehicle.vin, vehicle.display_name));
  }

  async resolveVehicle(selector?: string): Promise<VehicleSummary> {
    const vehicles = await this.listVehicles();
    return selectVehicle(vehicles, selector, effectiveDefaultVehicle(this.config));
  }

  async assertVinAllowed(vin: string): Promise<void> {
    if (!hasVehicleAllowlist()) {
      return;
    }
    const allowed = await this.allowedVinSet();
    if (!allowed.has(vin.trim().toUpperCase())) {
      throw new AppError(
        "vehicle_not_allowed",
        `Vehicle ${vin.trim().toUpperCase()} is not allowed for this MCP client.`,
      );
    }
  }

  async restrictToAllowedVehicles(data: unknown): Promise<unknown> {
    if (!hasVehicleAllowlist()) {
      return data;
    }
    return filterAllowlistedData(data, await this.allowedVinSet());
  }

  async assertInvoiceAllowed(invoiceId: string): Promise<void> {
    if (!hasVehicleAllowlist()) {
      return;
    }
    const history = await this.restrictToAllowedVehicles(await this.fleetGet("/api/1/dx/charging/history"));
    if (!containsInvoiceId(history, invoiceId)) {
      throw new AppError(
        "vehicle_not_allowed",
        "That charging invoice is not associated with a vehicle allowed for this MCP client.",
      );
    }
  }

  private async allowedVinSet(): Promise<Set<string>> {
    const vehicles = await this.listVehicles();
    return new Set(vehicles.map((vehicle) => vehicle.vin.toUpperCase()).filter(Boolean));
  }

  async fleetGet(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> {
    const result = await this.userRequest({
      method: "GET",
      path,
      query,
      baseUrl: this.config.fleetApiBase,
    });
    return result.data;
  }

  async fleetGetBinary(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<TeslaResponse> {
    return this.userRequest({
      method: "GET",
      path,
      query,
      baseUrl: this.config.fleetApiBase,
      accept: "application/pdf, application/json",
    });
  }

  async fleetPost(path: string, body?: unknown): Promise<unknown> {
    const result = await this.userRequest({
      method: "POST",
      path,
      body: body ?? {},
      baseUrl: this.config.fleetApiBase,
    });
    return result.data;
  }

  async partnerGet(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> {
    const token = await this.oauth.partnerToken();
    const result = await this.http.request({
      method: "GET",
      path,
      query,
      token,
      baseUrl: this.config.fleetApiBase,
    });
    return result.data;
  }

  async wakeUp(vin: string): Promise<unknown> {
    const baseUrl = this.config.proxyUrl ?? this.config.fleetApiBase;
    const result = await this.userRequest(
      {
        method: "POST",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`,
        body: {},
        baseUrl,
      },
      Boolean(this.config.proxyUrl),
    );
    return result.data;
  }

  async sendCommand(vin: string, command: string, body: Record<string, unknown> = {}): Promise<unknown> {
    if (this.config.proxyUrl) {
      const result = await this.userRequest(
        {
          method: "POST",
          path: `/api/1/vehicles/${encodeURIComponent(vin)}/command/${command}`,
          body,
          baseUrl: this.config.proxyUrl,
        },
        true,
      );
      return result.data;
    }

    try {
      const result = await this.userRequest({
        method: "POST",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/command/${command}`,
        body,
        baseUrl: this.config.fleetApiBase,
      });
      return result.data;
    } catch (error) {
      if (error instanceof AppError && looksLikeSigningRequired(error)) {
        throw new AppError(
          "proxy_required",
          `Command '${command}' requires Tesla Vehicle Command Protocol signing. Set TESLA_PROXY_URL to a running tesla-http-proxy that holds your virtual-key private key, then retry.`,
          error.details,
        );
      }
      throw error;
    }
  }

  private async userRequest(
    input: {
      method: "GET" | "POST" | "DELETE";
      path: string;
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      baseUrl: string;
      accept?: string;
    },
    viaProxy = false,
    retried = false,
  ): Promise<TeslaResponse> {
    const token = await this.oauth.getAccessToken();
    try {
      return await this.http.request({ ...input, token }, viaProxy);
    } catch (error) {
      if (!retried && error instanceof AppError && error.details?.status === 401) {
        await this.oauth.refreshAfterUnauthorized(token);
        return this.userRequest(input, viaProxy, true);
      }
      throw error;
    }
  }

  async energyPost(siteId: string, action: string, body: Record<string, unknown>): Promise<unknown> {
    return this.fleetPost(`/api/1/energy_sites/${encodeURIComponent(siteId)}/${action}`, body);
  }

  async status(): Promise<Record<string, unknown>> {
    const tokens = await this.oauth.currentTokens();
    const health = configHealth(this.config);
    let proxy: Record<string, unknown> = { configured: false };
    if (this.config.proxyUrl) {
      const ping = await this.http.ping(this.config.proxyUrl, true);
      proxy = { configured: true, reachable: ping.ok, status: ping.status ?? null, error: ping.error ?? null };
    }

    let tokenState: Record<string, unknown> = {
      present: Boolean(tokens?.refresh_token || this.config.refreshToken),
      access_token_cached: Boolean(tokens?.access_token),
      expires_at: tokenExpiryIso(tokens),
    };

    if (tokens?.refresh_token || this.config.refreshToken) {
      try {
        await this.oauth.getAccessToken();
        const latest = await this.oauth.currentTokens();
        tokenState = {
          present: true,
          access_token_cached: Boolean(latest?.access_token),
          expires_at: tokenExpiryIso(latest),
          refreshed: true,
        };
      } catch (error) {
        tokenState = {
          ...tokenState,
          refreshed: false,
          error: error instanceof Error ? error.message : "token refresh failed",
        };
      }
    }

    return {
      ok: Boolean(this.config.clientId) && Boolean(tokenState.present),
      config: health,
      token: tokenState,
      proxy,
    };
  }
}

function extractResponse(data: unknown): unknown {
  if (data && typeof data === "object" && "response" in data) {
    return (data as { response: unknown }).response;
  }
  return data;
}

function looksLikeSigningRequired(error: AppError): boolean {
  const haystack = `${error.message} ${JSON.stringify(error.details ?? {})}`.toLowerCase();
  return SIGNING_HINTS.some((hint) => haystack.includes(hint));
}

function containsInvoiceId(data: unknown, invoiceId: string): boolean {
  if (typeof data === "string" || typeof data === "number") {
    return String(data) === invoiceId;
  }
  if (Array.isArray(data)) {
    return data.some((item) => containsInvoiceId(item, invoiceId));
  }
  if (data && typeof data === "object") {
    return Object.values(data as Record<string, unknown>).some((value) => containsInvoiceId(value, invoiceId));
  }
  return false;
}
