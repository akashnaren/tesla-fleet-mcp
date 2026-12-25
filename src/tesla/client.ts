import type { ApprovalStore } from "../approval-store.js";
import type { OAuthClient } from "../auth/oauth.js";
import { tokenExpiryIso } from "../auth/token-store.js";
import { billedCallKind } from "../billed-calls.js";
import { assertEnergyAccess, effectiveDefaultVehicle, hasVehicleAllowlist, vehicleAllowed } from "../client-context.js";
import { configHealth } from "../config.js";
import { AppError, type AppConfig, type VehicleSummary } from "../types.js";
import type { UsageStore } from "../usage-store.js";
import { allowlistFromVehicles, filterAllowlistedData, type AllowlistFilterMode } from "../vehicle-allowlist.js";
import { vinRole } from "../vehicle-policy.js";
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
    private readonly usage?: UsageStore,
    private readonly approvals?: ApprovalStore,
  ) {}

  private listCache: { at: number; vehicles: VehicleSummary[] } | undefined;

  invalidateVehicleList(): void {
    this.listCache = undefined;
  }

  async listVehicles(options: { fresh?: boolean } = {}): Promise<VehicleSummary[]> {
    return (await this.fetchVehicleSummaries(options)).filter(
      (vehicle) => vehicleAllowed(vehicle.vin, vehicle.display_name) && vinRole(vehicle.vin) !== "unknown",
    );
  }

  async listReadableVehicles(options: { fresh?: boolean } = {}): Promise<VehicleSummary[]> {
    const vehicles = await this.listVehicles(options);
    if (!this.approvals) {
      return vehicles.filter((vehicle) => vinRole(vehicle.vin) === "owner");
    }
    await this.approvals.listPending();
    return vehicles.filter((vehicle) => this.approvals!.canRead(vehicle.vin));
  }

  async resolveVehicle(
    selector?: string,
    options: { fresh?: boolean; access?: "read" | "select" } = {},
  ): Promise<VehicleSummary> {
    const vehicles = await this.listVehicles(options);
    const selected = selectVehicle(vehicles, selector, effectiveDefaultVehicle(this.config));
    if (options.access !== "select") {
      await this.assertReadable(selected.vin, "resolve_vehicle");
    }
    return selected;
  }

  async assertVinAllowed(vin: string): Promise<void> {
    const normalized = vin.trim().toUpperCase();
    if (vinRole(normalized) === "unknown") {
      throw new AppError("vehicle_not_allowed", `Vehicle ${normalized} is outside the configured vehicle policy.`);
    }
    if (hasVehicleAllowlist()) {
      const allowed = await this.allowedVinSet();
      if (!allowed.has(normalized)) {
        throw new AppError(
          "vehicle_not_allowed",
          `Vehicle ${normalized} is not allowed for this MCP client.`,
        );
      }
    }
  }

  async assertReadable(vin: string, tool: string): Promise<void> {
    if (!this.approvals) {
      if (vinRole(vin) !== "owner") {
        throw new AppError("approval_required", "This vehicle needs Akash's approval.");
      }
      return;
    }
    await this.approvals.assertReadable(vin, tool);
  }

  async assertCommandAccess(vin: string, tool: string, args: Record<string, unknown>): Promise<void> {
    if (!this.approvals) {
      if (vinRole(vin) !== "owner") {
        throw new AppError("approval_required", "This vehicle needs Akash's approval.");
      }
      return;
    }
    await this.approvals.assertCommand(vin, tool, args);
  }

  async restrictToAllowedVehicles(data: unknown, mode: AllowlistFilterMode = "default"): Promise<unknown> {
    const accountVehicles = await this.fetchVehicleSummaries();
    const allowedVehicles = (await this.listReadableVehicles()).filter((vehicle) =>
      vehicleAllowed(vehicle.vin, vehicle.display_name),
    );
    if (!hasVehicleAllowlist() && allowedVehicles.length === accountVehicles.length) {
      return data;
    }
    return filterAllowlistedData(data, allowlistFromVehicles(allowedVehicles, accountVehicles), mode);
  }

  private async fetchVehicleSummaries(options: { fresh?: boolean } = {}): Promise<VehicleSummary[]> {
    const now = Date.now();
    if (
      !options.fresh &&
      this.listCache &&
      now - this.listCache.at <= this.config.vehicleListTtlMs
    ) {
      return this.listCache.vehicles;
    }
    const vehicles = await this.loadVehicleSummaries();
    this.listCache = { at: Date.now(), vehicles };
    return vehicles;
  }

  private async loadVehicleSummaries(): Promise<VehicleSummary[]> {
    const data = await this.fleetGet("/api/1/vehicles");
    const response = extractResponse(data);
    const list = Array.isArray(response) ? response : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => toVehicleSummary(item));
  }

  async assertInvoiceAllowed(invoiceId: string): Promise<void> {
    const readable = await this.listReadableVehicles();
    const known = (await this.listVehicles()).length;
    if (!hasVehicleAllowlist() && readable.length === known) {
      return;
    }
    const pageSize = 50;
    const maxPages = 20;
    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const page = await this.fleetGet("/api/1/dx/charging/history", { pageNo, pageSize });
      const history = await this.restrictToAllowedVehicles(page, "charging");
      if (containsInvoiceId(history, invoiceId)) {
        return;
      }
      if (chargingHistoryPageDone(page, pageSize)) {
        break;
      }
    }
    throw new AppError(
      "vehicle_not_allowed",
      "That charging invoice is not associated with a vehicle allowed for this MCP client.",
    );
  }

  private async allowedVinSet(): Promise<Set<string>> {
    const vehicles = await this.listVehicles();
    return new Set(vehicles.map((vehicle) => vehicle.vin.toUpperCase()).filter(Boolean));
  }

  async getCachedVehicleData(vin: string): Promise<unknown> {
    try {
      return await this.fleetGet(`/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data_cached`);
    } catch (error) {
      if (error instanceof AppError && error.details?.status === 404) {
        throw new AppError("cached_data_missing", "No cached vehicle data is available for this vehicle.", error.details);
      }
      if (error instanceof AppError && error.details?.status === 412) {
        throw new AppError(
          "cached_data_unsupported",
          "This vehicle does not support cached vehicle data.",
          error.details,
        );
      }
      throw error;
    }
  }

  async fleetGet(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> {
    assertEnergyPathAllowed(path);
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
    assertEnergyPathAllowed(path);
    return this.userRequest({
      method: "GET",
      path,
      query,
      baseUrl: this.config.fleetApiBase,
      accept: "application/pdf, application/json",
    });
  }

  async fleetPost(path: string, body?: unknown): Promise<unknown> {
    assertEnergyPathAllowed(path);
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
    this.invalidateVehicleList();
    return result.data;
  }

  async sendCommand(vin: string, command: string, body: Record<string, unknown> = {}): Promise<unknown> {
    if (!/^[a-z0-9_]+$/.test(command)) {
      throw new AppError("invalid_command", "Command name is invalid.");
    }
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
      this.invalidateVehicleList();
      return result.data;
    }

    try {
      const result = await this.userRequest({
        method: "POST",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/command/${command}`,
        body,
        baseUrl: this.config.fleetApiBase,
      });
      this.invalidateVehicleList();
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
      const result = await this.http.request({ ...input, token }, viaProxy);
      await this.recordBilledIfNeeded(input.path, result.status);
      return result;
    } catch (error) {
      if (!retried && error instanceof AppError && error.details?.status === 401) {
        await this.oauth.refreshAfterUnauthorized(token);
        return this.userRequest(input, viaProxy, true);
      }
      if (error instanceof AppError && typeof error.details?.status === "number") {
        await this.recordBilledIfNeeded(input.path, error.details.status);
        if (error.details.status === 408) {
          throw new AppError(
            "vehicle_offline",
            "The vehicle is offline or asleep. This server never wakes a car automatically.",
            error.details,
          );
        }
      }
      throw error;
    }
  }

  private async recordBilledIfNeeded(path: string, status: number): Promise<void> {
    if (!this.usage || status >= 500) {
      return;
    }
    const kind = billedCallKind(path);
    if (!kind) {
      return;
    }
    await this.usage.recordBilled(kind);
  }

  async energyPost(siteId: string, action: string, body: Record<string, unknown>): Promise<unknown> {
    if (!/^[a-z0-9_]+$/.test(action)) {
      throw new AppError("invalid_command", "Energy action is invalid.");
    }
    return this.fleetPost(`/api/1/energy_sites/${encodeURIComponent(siteId)}/${action}`, body);
  }

  async status(): Promise<Record<string, unknown>> {
    const tokens = await this.oauth.currentTokens();
    const health = configHealth(this.config);
    let proxy: Record<string, unknown> = { configured: false };
    if (this.config.proxyUrl) {
      const ping = await this.http.ping(this.config.proxyUrl, true);
      proxy = describeProxyReachability(ping);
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
      oauth: this.oauth.refreshHealth(),
      proxy,
    };
  }
}

function assertEnergyPathAllowed(path: string): void {
  if (path === "/api/1/products" || path.startsWith("/api/1/energy_sites/")) {
    assertEnergyAccess();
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

function chargingHistoryPageDone(page: unknown, pageSize: number): boolean {
  const rows = chargingHistoryRows(page);
  if (rows.length === 0 || rows.length < pageSize) {
    return true;
  }
  const total = chargingHistoryTotal(page);
  return total !== undefined && rows.length >= total;
}

function chargingHistoryRows(page: unknown): unknown[] {
  if (!page || typeof page !== "object") {
    return [];
  }
  const record = page as Record<string, unknown>;
  if (Array.isArray(record.response)) {
    return record.response;
  }
  if (record.response && typeof record.response === "object" && !Array.isArray(record.response)) {
    const nested = record.response as Record<string, unknown>;
    if (Array.isArray(nested.data)) {
      return nested.data;
    }
  }
  return Array.isArray(record.data) ? record.data : [];
}

function chargingHistoryTotal(page: unknown): number | undefined {
  if (!page || typeof page !== "object") {
    return undefined;
  }
  const record = page as Record<string, unknown>;
  for (const key of ["totalResults", "total_results", "total", "count"]) {
    if (typeof record[key] === "number") {
      return record[key];
    }
  }
  return undefined;
}

function describeProxyReachability(ping: {
  ok: boolean;
  status?: number;
  error?: string;
}): Record<string, unknown> {
  if (!ping.ok) {
    return {
      configured: true,
      reachable: false,
      proxy_reachable: false,
      status: ping.status ?? null,
      error: ping.error ?? null,
    };
  }
  if (ping.status === 403) {
    return {
      configured: true,
      reachable: true,
      proxy_reachable: true,
      status: 403,
      healthz: false,
      note: "tesla-http-proxy has no /healthz endpoint, so HTTP 403 confirms TLS reachability.",
      error: null,
    };
  }
  return {
    configured: true,
    reachable: true,
    proxy_reachable: true,
    status: ping.status ?? null,
    error: ping.error ?? null,
  };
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
