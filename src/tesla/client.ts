import type { OAuthClient } from "../auth/oauth.js";
import { tokenExpiryIso } from "../auth/token-store.js";
import { billedCallKind, isCountedLiveRead } from "../billed-calls.js";
import {
  assertEnergyAccess,
  effectiveDefaultVehicle,
  getClientContext,
  hasVehicleAllowlist,
  vehicleAllowed,
} from "../client-context.js";
import { liveReadAlreadyReserved, liveReadCapExempt } from "../live-read-context.js";
import { configHealth } from "../config.js";
import { requiredScopeForPath, tokenHasScope } from "../token-scopes.js";
import { AppError, type AppConfig, type VehicleSummary } from "../types.js";
import type { UsageStore } from "../usage-store.js";
import { allowlistFromVehicles, filterAllowlistedData, type AllowlistFilterMode } from "../vehicle-allowlist.js";
import { isVin, selectVehicle, toVehicleSummary } from "../vehicle-selector.js";
import type { TeslaHttp, TeslaResponse } from "./http.js";

const SIGNING_HINTS = [
  "vehicle_command_protocol",
  "unsigned",
  "command protocol",
  "signed command",
  "must be signed",
];

const MAX_INFLIGHT_KEYS = 64;

interface IdentityRecord {
  id: string;
  vehicle_id: string;
  vin: string;
  display_name: string;
  access_type: string | null;
  api_version: number | null;
}

interface DynamicState {
  state: string;
  at: number;
}

export class TeslaClient {
  constructor(
    readonly config: AppConfig,
    private readonly oauth: OAuthClient,
    private readonly http: TeslaHttp,
    private readonly usage?: UsageStore,
  ) {}

  private identityCache: { at: number; vehicles: IdentityRecord[] } | undefined;
  private readonly dynamicState = new Map<string, DynamicState>();
  private listInflight: Promise<VehicleSummary[]> | undefined;
  private readonly cachedDataInflight = new Map<string, Promise<unknown>>();
  private readonly getInflight = new Map<string, Promise<unknown>>();

  invalidateVehicleList(): void {
    this.identityCache = undefined;
    this.dynamicState.clear();
  }

  updateVehicleState(vin: string, state: string): void {
    const key = vin.trim().toUpperCase();
    if (!key || !state) {
      return;
    }
    this.dynamicState.set(key, { state, at: Date.now() });
    this.pruneDynamicState();
  }

  peekVehicle(vin: string): VehicleSummary | undefined {
    const identity = this.findIdentity(vin);
    if (!identity) {
      return undefined;
    }
    return this.mergeSummary(identity);
  }

  async listVehicles(options: { fresh?: boolean } = {}): Promise<VehicleSummary[]> {
    return (await this.fetchVehicleSummaries(options))
      .map((vehicle) => applyNickname(vehicle, this.config.vehicleNicknames))
      .filter((vehicle) => vehicleAllowed(vehicle.vin, vehicle.display_name, this.config.allowedVins));
  }

  async resolveVehicle(selector?: string, options: { fresh?: boolean } = {}): Promise<VehicleSummary> {
    const query = selector?.trim() || effectiveDefaultVehicle(this.config)?.trim();
    if (query && isVin(query)) {
      await this.assertVinAllowed(query);
    }
    if (query && isVin(query) && !options.fresh) {
      const cached = this.peekVehicle(query);
      if (cached && this.identityIsFresh() && this.dynamicIsFresh()) {
        if (!vehicleAllowed(cached.vin, cached.display_name, this.config.allowedVins)) {
          throw new AppError("vehicle_not_allowed", `Vehicle ${cached.vin.toUpperCase()} is not allowed for this server.`);
        }
        return cached;
      }
      if (!this.identityCache) {
        const vehicles = await this.listVehicles(options);
        return this.assertResolvedVehicle(selectVehicle(vehicles, query, effectiveDefaultVehicle(this.config)));
      }
    }
    const vehicles = await this.listVehicles(options);
    return this.assertResolvedVehicle(selectVehicle(vehicles, selector, effectiveDefaultVehicle(this.config)));
  }

  private async assertResolvedVehicle(vehicle: VehicleSummary): Promise<VehicleSummary> {
    await this.assertVinAllowed(vehicle.vin);
    if (!vehicleAllowed(vehicle.vin, vehicle.display_name, this.config.allowedVins)) {
      throw new AppError("vehicle_not_allowed", `Vehicle ${vehicle.vin.toUpperCase()} is not allowed for this server.`);
    }
    return vehicle;
  }

  async assertVinAllowed(vin: string): Promise<void> {
    const normalized = vin.trim().toUpperCase();
    if (this.config.allowedVins?.length && !this.config.allowedVins.includes(normalized)) {
      throw new AppError("vehicle_not_allowed", `Vehicle ${normalized} is not allowed for this server.`);
    }
    if (!hasVehicleAllowlist()) {
      return;
    }
    if (vehicleAllowed(normalized, "", this.config.allowedVins)) {
      return;
    }
    const allowed = await this.allowedVinSet();
    if (!allowed.has(normalized)) {
      throw new AppError(
        "vehicle_not_allowed",
        `Vehicle ${normalized} is not allowed for this MCP client.`,
      );
    }
  }

  async restrictToAllowedVehicles(data: unknown, mode: AllowlistFilterMode = "default"): Promise<unknown> {
    if (!this.hasAnyVehicleAllowlist()) {
      return data;
    }
    const accountVehicles = await this.fetchVehicleSummaries();
    const allowedVehicles = accountVehicles.filter((vehicle) =>
      vehicleAllowed(vehicle.vin, vehicle.display_name, this.config.allowedVins),
    );
    return filterAllowlistedData(data, allowlistFromVehicles(allowedVehicles, accountVehicles), mode);
  }

  private hasAnyVehicleAllowlist(): boolean {
    return hasVehicleAllowlist() || Boolean(this.config.allowedVins?.length);
  }

  private identityIsFresh(): boolean {
    return Boolean(
      this.identityCache && Date.now() - this.identityCache.at <= this.config.vehicleIdentityTtlMs,
    );
  }

  private dynamicIsFresh(): boolean {
    if (!this.identityCache) {
      return false;
    }
    const now = Date.now();
    return this.identityCache.vehicles.every((vehicle) => {
      const dynamic = this.dynamicState.get(vehicle.vin.toUpperCase());
      return Boolean(dynamic && now - dynamic.at <= this.config.vehicleListTtlMs);
    });
  }

  private findIdentity(selector: string): IdentityRecord | undefined {
    if (!this.identityCache) {
      return undefined;
    }
    const query = selector.trim();
    const upper = query.toUpperCase();
    const lowered = query.toLowerCase();
    return this.identityCache.vehicles.find(
      (vehicle) =>
        vehicle.vin.toUpperCase() === upper ||
        vehicle.id === query ||
        vehicle.vehicle_id === query ||
        vehicle.display_name.toLowerCase() === lowered,
    );
  }

  private mergeSummary(identity: IdentityRecord): VehicleSummary {
    const dynamic = this.dynamicState.get(identity.vin.toUpperCase());
    return {
      ...identity,
      state: dynamic?.state ?? "",
    };
  }

  private mergedVehicles(): VehicleSummary[] {
    return (this.identityCache?.vehicles ?? []).map((vehicle) => this.mergeSummary(vehicle));
  }

  private async fetchVehicleSummaries(options: { fresh?: boolean } = {}): Promise<VehicleSummary[]> {
    if (!options.fresh && this.identityIsFresh() && this.dynamicIsFresh()) {
      return this.mergedVehicles();
    }
    if (this.listInflight) {
      return this.listInflight;
    }
    const run = this.loadAndStoreVehicleSummaries().finally(() => {
      if (this.listInflight === run) {
        this.listInflight = undefined;
      }
    });
    this.listInflight = run;
    return run;
  }

  private async loadAndStoreVehicleSummaries(): Promise<VehicleSummary[]> {
    const vehicles = await this.loadVehicleSummaries();
    const now = Date.now();
    this.identityCache = {
      at: now,
      vehicles: vehicles.map((vehicle) => ({
        id: vehicle.id,
        vehicle_id: vehicle.vehicle_id,
        vin: vehicle.vin,
        display_name: vehicle.display_name,
        access_type: vehicle.access_type,
        api_version: vehicle.api_version,
      })),
    };
    for (const vehicle of vehicles) {
      this.dynamicState.set(vehicle.vin.toUpperCase(), { state: vehicle.state, at: now });
    }
    this.pruneDynamicState();
    return vehicles;
  }

  private pruneDynamicState(): void {
    if (this.dynamicState.size <= MAX_INFLIGHT_KEYS) {
      return;
    }
    const allowed = new Set((this.identityCache?.vehicles ?? []).map((vehicle) => vehicle.vin.toUpperCase()));
    for (const key of this.dynamicState.keys()) {
      if (!allowed.has(key)) {
        this.dynamicState.delete(key);
      }
    }
  }

  private async loadVehicleSummaries(): Promise<VehicleSummary[]> {
    const vehicles: VehicleSummary[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const data = await this.fleetGet("/api/1/vehicles", page === 1 ? undefined : { page, per_page: 100 });
      const response = extractResponse(data);
      const list = Array.isArray(response) ? response : [];
      vehicles.push(
        ...list
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => toVehicleSummary(item)),
      );
      if (list.length < 100) {
        break;
      }
    }
    return vehicles;
  }

  async assertInvoiceAllowed(invoiceId: string): Promise<void> {
    if (!this.hasAnyVehicleAllowlist()) {
      return;
    }
    const pageSize = 50;
    const maxPages = 20;
    let collected = 0;
    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const page = await this.fleetGet("/api/1/dx/charging/history", { pageNo, pageSize });
      const history = await this.restrictToAllowedVehicles(page, "charging");
      if (containsInvoiceId(history, invoiceId)) {
        return;
      }
      const rows = chargingHistoryRows(page);
      collected += rows.length;
      if (chargingHistoryPageDone(page, collected, pageSize)) {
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
    const key = vin.trim().toUpperCase();
    const existing = this.cachedDataInflight.get(key);
    if (existing) {
      return existing;
    }
    const run = this.loadCachedVehicleData(vin).finally(() => {
      if (this.cachedDataInflight.get(key) === run) {
        this.cachedDataInflight.delete(key);
      }
    });
    this.cachedDataInflight.set(key, run);
    this.pruneInflight(this.cachedDataInflight);
    return run;
  }

  private pruneInflight(map: Map<string, Promise<unknown>>): void {
    if (map.size <= MAX_INFLIGHT_KEYS) {
      return;
    }
    const first = map.keys().next().value;
    if (first !== undefined) {
      map.delete(first);
    }
  }

  private async loadCachedVehicleData(vin: string): Promise<unknown> {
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
    const key = `${path}?${JSON.stringify(query ?? {})}:${liveReadCapExempt() ? "exempt" : "counted"}`;
    const existing = this.getInflight.get(key);
    if (existing) {
      return existing;
    }
    const run = this.userRequest({
      method: "GET",
      path,
      query,
      baseUrl: this.config.fleetApiBase,
    })
      .then((result) => result.data)
      .finally(() => {
        if (this.getInflight.get(key) === run) {
          this.getInflight.delete(key);
        }
      });
    this.getInflight.set(key, run);
    this.pruneInflight(this.getInflight);
    return run;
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

  async fleetDelete(path: string, query?: Record<string, string>): Promise<unknown> {
    assertEnergyPathAllowed(path);
    const result = await this.userRequest({
      method: "DELETE",
      path,
      query,
      baseUrl: this.config.fleetApiBase,
    });
    return result.data;
  }

  // tesla-http-proxy signs the config, so this goes through the proxy when one is configured.
  async createFleetTelemetryConfig(body: { vins: string[]; config: unknown }): Promise<unknown> {
    const result = await this.userRequest(
      {
        method: "POST",
        path: "/api/1/vehicles/fleet_telemetry_config",
        body,
        baseUrl: this.config.proxyUrl ?? this.config.fleetApiBase,
      },
      Boolean(this.config.proxyUrl),
    );
    return result.data;
  }

  async partnerPost(path: string, body?: unknown): Promise<unknown> {
    const token = await this.oauth.partnerToken();
    const result = await this.http.request({
      method: "POST",
      path,
      body: body ?? {},
      token,
      baseUrl: this.config.fleetApiBase,
    });
    return result.data;
  }

  async partnerGet(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> {
    const token = await this.oauth.partnerToken();
    assertRequiredScope(token, path);
    const reservedHere = await this.reserveCountedLiveRead("GET", path);
    try {
      const result = await this.http.request({
        method: "GET",
        path,
        query,
        token,
        baseUrl: this.config.fleetApiBase,
      });
      return result.data;
    } catch (error) {
      if (reservedHere) {
        await this.usage?.releaseLiveRead(getClientContext()?.id);
      }
      throw mapScopeError(error, path);
    }
  }

  async wakeUp(vin: string): Promise<unknown> {
    const baseUrl = this.config.proxyUrl ?? this.config.fleetApiBase;
    const result = await this.userRequest(
      {
        method: "POST",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`,
        body: {},
        baseUrl,
        timeoutMs: this.config.wakeTimeoutMs,
      },
      Boolean(this.config.proxyUrl),
    );
    const state = vehicleStateFromPayload(result.data);
    if (state) {
      this.updateVehicleState(vin, state);
    }
    return result.data;
  }

  async sendCommand(
    vin: string,
    command: string,
    body: Record<string, unknown> = {},
    options: { restOnly?: boolean | undefined } = {},
  ): Promise<unknown> {
    if (!/^[a-z0-9_]+$/.test(command)) {
      throw new AppError("invalid_command", "Command name is invalid.");
    }
    if (this.config.proxyUrl && !options.restOnly) {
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
      if (!options.restOnly && error instanceof AppError && looksLikeSigningRequired(error)) {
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
      timeoutMs?: number;
    },
    viaProxy = false,
    retried = false,
    reservedHere = false,
  ): Promise<TeslaResponse> {
    let token = "";
    try {
      token = await this.oauth.getAccessToken();
      assertRequiredScope(token, input.path);
      if (!retried) {
        reservedHere = await this.reserveCountedLiveRead(input.method, input.path);
      }
      const result = await this.http.request({ ...input, token }, viaProxy);
      await this.recordBilledIfNeeded(input.path, result.status);
      return result;
    } catch (error) {
      if (!retried && error instanceof AppError && error.details?.status === 401) {
        try {
          await this.oauth.refreshAfterUnauthorized(token);
        } catch (refreshError) {
          if (reservedHere) {
            await this.usage?.releaseLiveRead(getClientContext()?.id);
          }
          throw refreshError;
        }
        return this.userRequest(input, viaProxy, true, reservedHere);
      }
      if (reservedHere) {
        await this.usage?.releaseLiveRead(getClientContext()?.id);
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
      throw mapScopeError(error, input.path);
    }
  }

  private async reserveCountedLiveRead(method: string, path: string): Promise<boolean> {
    if (!this.usage || liveReadAlreadyReserved() || liveReadCapExempt() || !isCountedLiveRead(method, path)) {
      return false;
    }
    const client = getClientContext();
    if (!(await this.usage.tryReserveLiveRead(client?.id, client?.liveReadDailyCap))) {
      throw new AppError(
        "live_read_cap",
        `Daily live-read cap of ${this.config.liveReadDailyCap} has been reached.`,
        { live_read_daily_cap: this.config.liveReadDailyCap, live_reads_today: await this.usage.liveReadsToday() },
      );
    }
    return true;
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

export function vehicleStateFromPayload(data: unknown): string | undefined {
  const response = extractResponse(data);
  if (!response || typeof response !== "object") {
    return undefined;
  }
  const state = (response as { state?: unknown }).state;
  return typeof state === "string" && state ? state : undefined;
}

function assertEnergyPathAllowed(path: string): void {
  if (path === "/api/1/products" || path.startsWith("/api/1/energy_sites/")) {
    assertEnergyAccess();
  }
}

function assertRequiredScope(token: string, path: string): void {
  const scope = requiredScopeForPath(path);
  if (!scope) {
    return;
  }
  if (tokenHasScope(token, scope) === false) {
    throw missingScopeError(scope, path);
  }
}

function mapScopeError(error: unknown, path: string): unknown {
  const scope = requiredScopeForPath(path);
  if (!scope || !(error instanceof AppError) || error.details?.status !== 403) {
    return error;
  }
  return missingScopeError(scope, path, error.details);
}

function missingScopeError(scope: string, path: string, details?: Record<string, unknown>): AppError {
  return new AppError(
    "missing_scope",
    `This token lacks the ${scope} scope required for ${path}.`,
    { ...(details ?? {}), required_scope: scope, retryable: false },
  );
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

function chargingHistoryPageDone(page: unknown, collected: number, pageSize: number): boolean {
  const rows = chargingHistoryRows(page);
  if (rows.length === 0) {
    return true;
  }
  const meta = chargingHistoryPageMeta(page);
  if (meta.hasMore === false) {
    return true;
  }
  if (meta.total !== undefined) {
    return collected >= meta.total;
  }
  if (meta.hasMore === true) {
    return false;
  }
  return rows.length < pageSize;
}

function chargingHistoryPageMeta(page: unknown): { total?: number; hasMore?: boolean } {
  if (!page || typeof page !== "object") {
    return {};
  }
  const record = page as Record<string, unknown>;
  const nested =
    record.response && typeof record.response === "object" && !Array.isArray(record.response)
      ? (record.response as Record<string, unknown>)
      : record;
  const total = chargingHistoryTotal(nested) ?? chargingHistoryTotal(record);
  const hasMoreRaw = nested.hasMoreData ?? nested.has_more_data ?? nested.hasMore ?? record.hasMoreData;
  return {
    ...(total !== undefined ? { total } : {}),
    ...(typeof hasMoreRaw === "boolean" ? { hasMore: hasMoreRaw } : {}),
  };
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

function applyNickname(vehicle: VehicleSummary, nicknames: Record<string, string> | undefined): VehicleSummary {
  const nickname = nicknames?.[vehicle.vin.toUpperCase()];
  return nickname ? { ...vehicle, display_name: nickname } : vehicle;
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
