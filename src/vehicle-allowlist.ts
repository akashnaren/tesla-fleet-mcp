import { AsyncLocalStorage } from "node:async_hooks";
import { logError } from "./logger.js";
import { TELEMETRY_FIELD_NAMES } from "./telemetry-field-names.js";
import type { VehicleSummary } from "./types.js";

const telemetryFilterReasons = new AsyncLocalStorage<string[]>();

export function runWithTelemetryFilterReasons<T>(reasons: string[], fn: () => T): T {
  return telemetryFilterReasons.run(reasons, fn);
}

function noteTelemetryFilterReason(reason: string): void {
  telemetryFilterReasons.getStore()?.push(reason);
}

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/i;
const VIN_IN_TEXT = /[A-HJ-NPR-Z0-9]{17}/gi;
const VEHICLE_ID_KEYS = new Set(["vehicleid", "vehicleids"]);
const VEHICLE_RECORD_KEYS = new Set(["vin", "vehiclevin", "vehicleid", "vehicleids", "displayname", "accesstype"]);
const VEHICLE_ARRAY_KEYS = new Set(["vehicles", "vehiclelist"]);
const TOTAL_KEYS = new Set(["count", "total", "totalresults", "totalcount", "sessions"]);
const DROP = Symbol("drop");

interface VehicleAllowlist {
  vins: Set<string>;
  ids: Set<string>;
  knownIds: Set<string>;
}

export type AllowlistFilterMode = "default" | "charging" | "account" | "products" | "profile" | "telemetry_config";

const COMPLETE_CERTIFICATE_PEM =
  /^\s*(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*)+$/;

export function allowlistFromVehicles(
  allowedVehicles: VehicleSummary[],
  accountVehicles: VehicleSummary[] = allowedVehicles,
): VehicleAllowlist {
  const vins = new Set<string>();
  const ids = new Set<string>();
  const knownIds = new Set<string>();
  for (const vehicle of allowedVehicles) {
    if (vehicle.vin) {
      vins.add(vehicle.vin.toUpperCase());
    }
    addVehicleIds(ids, vehicle);
  }
  for (const vehicle of accountVehicles) {
    addVehicleIds(knownIds, vehicle);
  }
  return { vins, ids, knownIds };
}

function addVehicleIds(target: Set<string>, vehicle: VehicleSummary): void {
  if (vehicle.id) {
    target.add(vehicle.id);
  }
  if (vehicle.vehicle_id) {
    target.add(vehicle.vehicle_id);
  }
}

export function filterAllowlistedData(
  data: unknown,
  allowlist: VehicleAllowlist,
  mode: AllowlistFilterMode = "default",
): unknown {
  const input = mode === "telemetry_config" ? omitTelemetryConfigCertificate(data) : data;
  const filterMode = mode === "telemetry_config" ? "default" : mode;
  const filtered = filterValue(input, allowlist, filterMode, true, undefined, false, mode === "telemetry_config");
  const result = filtered === DROP ? null : filtered;
  if (mode === "telemetry_config" && telemetryConfigBlank(result)) {
    noteTelemetryFilterReason("config_blank");
  }
  if (filterMode === "charging" && result && typeof result === "object") {
    rewriteChargingTotals(result);
  }
  return result;
}

function telemetryConfigBlank(result: unknown): boolean {
  if (result == null) {
    return true;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  const root = result as Record<string, unknown>;
  if (Object.keys(root).length === 0) {
    return true;
  }
  const response = root.response;
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  const config = (response as Record<string, unknown>).config;
  return Boolean(config && typeof config === "object" && !Array.isArray(config) && Object.keys(config).length === 0);
}

const TELEMETRY_ISS_BASE64 = /^[A-Za-z0-9+/]{87}=$/;

/**
 * For fleet_telemetry_config_get only, and only when the requested VIN is on
 * TESLA_ALLOWED_VINS: accept response.config.iss only as canonical base64 of
 * exactly 88 characters decoding to 65 bytes whose first byte is 0x04, and only
 * when those bytes contain no disallowed VIN. The deployment config does not
 * hold the telemetry issuer public key, so iss is omitted from the output, the
 * same way ca is omitted. A rejected iss is dropped and a reason code is logged.
 * The rest of the config stays subject to the existing VIN filter. When
 * TESLA_ALLOWED_VINS is unset, leave the payload unchanged.
 */
export function applyTelemetryConfigIssPolicy(
  data: unknown,
  requestedVin: string,
  allowedVins: readonly string[] | undefined,
): unknown {
  if (!allowedVins?.length) {
    return data;
  }
  const requested = requestedVin.trim().toUpperCase();
  if (!VIN_PATTERN.test(requested) || !allowedVins.includes(requested)) {
    return data;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const root = data as Record<string, unknown>;
  const response = root.response;
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return data;
  }
  const responseRecord = response as Record<string, unknown>;
  const config = responseRecord.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return data;
  }
  const configRecord = config as Record<string, unknown>;
  if (!("iss" in configRecord)) {
    return data;
  }
  const reason = telemetryIssuerKeyRejectReason(configRecord.iss, allowedVins);
  if (reason) {
    logError(`Telemetry config iss omitted: ${reason}`);
    noteTelemetryFilterReason(reason);
  } else {
    noteTelemetryFilterReason("iss_omitted");
  }
  const { iss: _omittedIss, ...configWithoutIss } = configRecord;
  return {
    ...root,
    response: {
      ...responseRecord,
      config: configWithoutIss,
    },
  };
}

function telemetryIssuerKeyRejectReason(iss: unknown, allowedVins: readonly string[]): string | undefined {
  if (typeof iss !== "string") {
    return "iss_not_string";
  }
  if (iss.length !== 88) {
    return "iss_length";
  }
  if (!TELEMETRY_ISS_BASE64.test(iss)) {
    return "iss_not_canonical";
  }
  const decoded = Buffer.from(iss, "base64");
  if (decoded.toString("base64") !== iss) {
    return "iss_not_canonical";
  }
  if (decoded.length !== 65) {
    return "iss_decoded_length";
  }
  if (decoded[0] !== 0x04) {
    return "iss_prefix";
  }
  if (decodedKeyContainsDisallowedVin(decoded, allowedVins)) {
    return "iss_disallowed_vin";
  }
  return undefined;
}

function decodedKeyContainsDisallowedVin(decoded: Buffer, allowedVins: readonly string[]): boolean {
  const allowed = new Set(allowedVins);
  const text = decoded.toString("latin1");
  return vinsInText(text).some((vin) => !allowed.has(vin));
}

function omitTelemetryConfigCertificate(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const root = data as Record<string, unknown>;
  const response = root.response;
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return data;
  }
  const responseRecord = response as Record<string, unknown>;
  const config = responseRecord.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return data;
  }
  const configRecord = config as Record<string, unknown>;
  if (typeof configRecord.ca !== "string" || !isCompleteCertificatePem(configRecord.ca)) {
    return data;
  }
  noteTelemetryFilterReason("ca_omitted");
  const { ca: _omittedCa, ...configWithoutCa } = configRecord;
  return {
    ...root,
    response: {
      ...responseRecord,
      config: configWithoutCa,
    },
  };
}

function isCompleteCertificatePem(value: string): boolean {
  return COMPLETE_CERTIFICATE_PEM.test(value);
}

function filterValue(
  value: unknown,
  allowlist: VehicleAllowlist,
  mode: AllowlistFilterMode,
  topLevel: boolean,
  parentKey: string | undefined,
  insideMatchedChargingRecord: boolean,
  telemetryConfig: boolean,
): unknown {
  if (typeof value === "string") {
    if (stringHasDisallowedVin(value, allowlist)) {
      if (telemetryConfig) {
        noteTelemetryFilterReason("string_dropped_disallowed_vin");
      }
      return DROP;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const itemMode = parentKey && VEHICLE_ARRAY_KEYS.has(normalizeKey(parentKey)) ? "account" : mode;
    return value
      .map((item) => filterArrayItem(item, allowlist, itemMode, parentKey, insideMatchedChargingRecord, telemetryConfig))
      .filter((item) => item !== DROP);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;
  if (mode === "charging" && topLevel && shouldDropBareChargingTopLevel(record, allowlist)) {
    return DROP;
  }
  if (
    mode === "charging" &&
    !topLevel &&
    parentKey &&
    normalizeKey(parentKey) === "metadata" &&
    !insideMatchedChargingRecord &&
    !chargingRecordAllowed(record, allowlist) &&
    (looksLikeChargingRecord(record) ||
      chargingSubtreeDisallowed(record, allowlist) ||
      Object.keys(record).length === 0)
  ) {
    return DROP;
  }
  if (!topLevel && shouldDropRecord(record, allowlist, mode, insideMatchedChargingRecord, telemetryConfig)) {
    if (telemetryConfig && referencesDisallowedVin(record, allowlist, true)) {
      noteTelemetryFilterReason("record_dropped_disallowed_vin");
    }
    return DROP;
  }

  const nextInsideMatched =
    mode === "charging" && (insideMatchedChargingRecord || chargingRecordAllowed(record, allowlist));
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (keyHasDisallowedVin(key, allowlist, telemetryConfig)) {
      if (telemetryConfig) {
        noteTelemetryFilterReason("key_skipped_disallowed_vin");
      }
      continue;
    }
    const filtered = filterValue(child, allowlist, mode, false, key, nextInsideMatched, telemetryConfig);
    if (filtered !== DROP) {
      next[key] = filtered;
    }
  }
  if (mode !== "charging") {
    rewriteTotals(record, next);
  }
  return next;
}

function filterArrayItem(
  item: unknown,
  allowlist: VehicleAllowlist,
  mode: AllowlistFilterMode,
  parentKey: string | undefined,
  insideMatchedChargingRecord: boolean,
  telemetryConfig: boolean,
): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    if (
      mode === "charging" &&
      parentKey &&
      isVehicleIdKey(parentKey) &&
      (typeof item === "string" || typeof item === "number") &&
      !allowlist.ids.has(String(item).trim())
    ) {
      return DROP;
    }
    return filterValue(item, allowlist, mode, false, undefined, insideMatchedChargingRecord, telemetryConfig);
  }
  const record = item as Record<string, unknown>;
  if (mode === "products" && isEnergySiteRecord(record) && !hasVehicleIdentity(record)) {
    return referencesDisallowedVin(record, allowlist)
      ? DROP
      : filterValue(record, allowlist, "default", false, undefined, false, telemetryConfig);
  }
  if (mode === "profile") {
    if (isVehicleRecord(record) && !positivelyMatched(record, allowlist)) {
      return DROP;
    }
    return filterValue(record, allowlist, "profile", false, undefined, false, telemetryConfig);
  }
  if (mode === "charging") {
    if (chargingSubtreeDisallowed(record, allowlist)) {
      return DROP;
    }
    if (!insideMatchedChargingRecord && !chargingRecordAllowed(record, allowlist)) {
      return DROP;
    }
    return filterValue(
      record,
      allowlist,
      mode,
      false,
      undefined,
      insideMatchedChargingRecord || chargingRecordAllowed(record, allowlist),
      telemetryConfig,
    );
  }
  if (mode === "account" && !positivelyMatched(record, allowlist)) {
    return DROP;
  }
  if (shouldDropRecord(record, allowlist, mode, false, telemetryConfig)) {
    return DROP;
  }
  return filterValue(record, allowlist, mode === "products" ? "default" : mode, false, undefined, false, telemetryConfig);
}

function shouldDropBareChargingTopLevel(record: Record<string, unknown>, allowlist: VehicleAllowlist): boolean {
  if (isChargingContainer(record) || chargingRecordAllowed(record, allowlist)) {
    return false;
  }
  if (chargingSubtreeDisallowed(record, allowlist)) {
    return true;
  }
  if (looksLikeChargingRecord(record) || hasVehicleIdentity(record) || objectLooksLikeUnidentifiedVehicleRecord(record)) {
    return true;
  }
  const keys = Object.keys(record).map((key) => normalizeKey(key));
  return keys.length > 0 && keys.every((key) => key === "metadata");
}

function chargingRecordAllowed(record: Record<string, unknown>, allowlist: VehicleAllowlist): boolean {
  if (chargingSubtreeDisallowed(record, allowlist)) {
    return false;
  }
  const vins = recordVins(record);
  if (vins.length > 0) {
    return vins.every((vin) => allowlist.vins.has(vin));
  }
  // charging_sessions and charging_history fixtures on main keep a row that has no vin
  // but a vehicle_id belonging to an allowed car. A row with neither is dropped.
  const ids = recordVehicleIds(record);
  return ids.length > 0 && ids.every((id) => allowlist.ids.has(id));
}

function chargingSubtreeDisallowed(value: unknown, allowlist: VehicleAllowlist): boolean {
  if (collectChargingVins(value).some((vin) => !allowlist.vins.has(vin))) {
    return true;
  }
  return collectChargingVehicleIds(value, allowlist).some((id) => !allowlist.ids.has(id));
}

function collectChargingVins(value: unknown, keyHint?: string): string[] {
  if (typeof value === "string") {
    const found = vinsInText(value);
    if (keyHint && isVinKey(keyHint) && value.trim()) {
      found.push(value.trim().toUpperCase());
    }
    return found;
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectChargingVins(item, keyHint));
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const found: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    found.push(...vinsInText(key));
    found.push(...collectChargingVins(child, key));
  }
  return found;
}

function collectChargingVehicleIds(value: unknown, allowlist: VehicleAllowlist, keyHint?: string): string[] {
  if (typeof value === "string" || typeof value === "number") {
    const normalized = String(value).trim();
    if (!normalized) {
      return [];
    }
    if (keyHint && isVehicleIdKey(keyHint)) {
      return [normalized];
    }
    if (keyHint && normalizeKey(keyHint) === "id" && allowlist.knownIds.has(normalized)) {
      return [normalized];
    }
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectChargingVehicleIds(item, allowlist, keyHint));
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const ids: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    ids.push(...collectChargingVehicleIds(child, allowlist, key));
  }
  return ids;
}

function shouldDropRecord(
  record: Record<string, unknown>,
  allowlist: VehicleAllowlist,
  mode: AllowlistFilterMode,
  insideMatchedChargingRecord: boolean,
  telemetryConfig: boolean,
): boolean {
  if (mode === "profile") {
    if (isVehicleRecord(record) && !positivelyMatched(record, allowlist)) {
      return true;
    }
    if (hasVehicleIdentity(record) && !positivelyMatched(record, allowlist)) {
      return true;
    }
    return false;
  }
  if (mode !== "charging" && referencesDisallowedVin(record, allowlist, telemetryConfig)) {
    return true;
  }
  if (mode === "charging") {
    if (!isChargingContainer(record) && chargingSubtreeDisallowed(record, allowlist)) {
      return true;
    }
    if (!insideMatchedChargingRecord && !isChargingContainer(record) && !chargingRecordAllowed(record, allowlist)) {
      return (
        objectLooksLikeUnidentifiedVehicleRecord(record) ||
        hasVehicleIdentity(record) ||
        looksLikeChargingRecord(record)
      );
    }
    return false;
  }
  if (mode === "products" && isEnergySiteRecord(record) && !hasVehicleIdentity(record)) {
    return false;
  }
  if (hasVehicleIdentity(record) && !positivelyMatched(record, allowlist)) {
    return true;
  }
  if (objectLooksLikeUnidentifiedVehicleRecord(record) && !positivelyMatched(record, allowlist)) {
    return true;
  }
  if (isVehicleScopedRecord(record) && !positivelyMatched(record, allowlist)) {
    return true;
  }
  return false;
}

function isVehicleScopedRecord(record: Record<string, unknown>): boolean {
  if (isVehicleRecord(record)) {
    return true;
  }
  if (isEnergySiteRecord(record)) {
    return false;
  }
  const keys = Object.keys(record).map((key) => normalizeKey(key));
  return (
    keys.includes("sessionid") ||
    keys.includes("contentid") ||
    keys.includes("invoiceid") ||
    keys.includes("orderid") ||
    keys.includes("chargeid")
  );
}

function positivelyMatched(record: Record<string, unknown>, allowlist: VehicleAllowlist): boolean {
  if (referencesDisallowedVin(record, allowlist)) {
    return false;
  }
  const vins = recordVins(record);
  if (vins.length > 0) {
    return vins.every((vin) => allowlist.vins.has(vin));
  }
  return recordVehicleIds(record).some((id) => allowlist.ids.has(id));
}

function recordVins(record: Record<string, unknown>): string[] {
  const vins: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (isVinKey(key) && typeof value === "string" && value.trim()) {
      vins.push(value.trim().toUpperCase());
    }
  }
  return vins;
}

function recordVehicleIds(record: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const vehicleRecord = isVehicleRecord(record);
  for (const [key, value] of Object.entries(record)) {
    const lowered = normalizeKey(key);
    if (VEHICLE_ID_KEYS.has(lowered) || (lowered === "id" && vehicleRecord)) {
      ids.push(...vehicleIdsFromValue(value));
    }
  }
  return ids;
}

function vehicleIdsFromValue(value: unknown): string[] {
  if (typeof value === "string" || typeof value === "number") {
    const normalized = String(value).trim();
    return normalized ? [normalized] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => vehicleIdsFromValue(item));
  }
  return [];
}

function isVehicleIdKey(key: string): boolean {
  return VEHICLE_ID_KEYS.has(normalizeKey(key));
}

function isChargingContainer(record: Record<string, unknown>): boolean {
  if (looksLikeChargingRecord(record)) {
    return false;
  }
  if (Array.isArray(record.response) || (record.response && typeof record.response === "object")) {
    return true;
  }
  if (["data", "results", "sessions", "history"].some((key) => Array.isArray(record[key]))) {
    return true;
  }
  const hasTotal = Object.keys(record).some((key) => TOTAL_KEYS.has(normalizeKey(key)));
  return hasTotal && ["data", "results", "sessions", "history"].some((key) => key in record && record[key] == null);
}

function looksLikeChargingRecord(record: Record<string, unknown>): boolean {
  if (hasVehicleIdentity(record) || objectLooksLikeUnidentifiedVehicleRecord(record) || isVehicleScopedRecord(record)) {
    return true;
  }
  const keys = Object.keys(record).map((key) => normalizeKey(key));
  return keys.includes("fees") || keys.includes("invoices") || keys.includes("usagebase") || keys.includes("totaldue");
}

function rewriteChargingTotals(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      rewriteChargingTotals(item);
    }
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  const record = value as Record<string, unknown>;
  const kept = countKeptRows(record);
  if (isChargingContainer(record)) {
    for (const [key, child] of Object.entries(record)) {
      if (TOTAL_KEYS.has(normalizeKey(key)) && chargingTotalValue(child)) {
        record[key] = kept;
      }
    }
    if (record.summary && typeof record.summary === "object" && !Array.isArray(record.summary)) {
      rewriteSummary(record.summary as Record<string, unknown>, kept);
    }
  }
  for (const child of Object.values(record)) {
    rewriteChargingTotals(child);
  }
}

function isVehicleRecord(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => VEHICLE_RECORD_KEYS.has(normalizeKey(key)));
}

function hasVehicleIdentity(record: Record<string, unknown>): boolean {
  return recordVins(record).length > 0 || recordVehicleIds(record).length > 0;
}

function isEnergySiteRecord(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record).map((key) => normalizeKey(key));
  return keys.includes("energysiteid") || keys.includes("resourcetype");
}

function objectLooksLikeUnidentifiedVehicleRecord(record: Record<string, unknown>): boolean {
  if (hasVehicleIdentity(record)) {
    return false;
  }
  const keys = Object.keys(record).map((key) => normalizeKey(key));
  return (
    keys.includes("sessionid") ||
    keys.includes("contentid") ||
    keys.includes("invoiceid") ||
    keys.includes("orderid")
  );
}

function referencesDisallowedVin(value: unknown, allowlist: VehicleAllowlist, telemetryConfig = false): boolean {
  return collectRecordVins(value, undefined, telemetryConfig).some((vin) => !allowlist.vins.has(vin));
}

function collectRecordVins(value: unknown, keyHint?: string, telemetryConfig = false): string[] {
  if (typeof value === "string") {
    const found = vinsInText(value);
    if (keyHint && isVinKey(keyHint) && value.trim()) {
      found.push(value.trim().toUpperCase());
    }
    return found;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  const found: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (!(telemetryConfig && TELEMETRY_FIELD_NAMES.has(key))) {
      found.push(...vinsInText(key));
    }
    found.push(...collectRecordVins(child, key, telemetryConfig));
  }
  return found;
}

function stringHasDisallowedVin(value: string, allowlist: VehicleAllowlist): boolean {
  return vinsInText(value).some((vin) => !allowlist.vins.has(vin));
}

function keyHasDisallowedVin(key: string, allowlist: VehicleAllowlist, telemetryConfig = false): boolean {
  if (telemetryConfig && TELEMETRY_FIELD_NAMES.has(key)) {
    return false;
  }
  return vinsInText(key).some((vin) => !allowlist.vins.has(vin));
}

function vinsInText(value: string): string[] {
  const matches = value.toUpperCase().match(VIN_IN_TEXT) ?? [];
  return matches.filter((item) => VIN_PATTERN.test(item));
}

function isVinKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return normalized === "vin" || normalized === "vehiclevin";
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/_/g, "");
}

function rewriteTotals(original: Record<string, unknown>, filtered: Record<string, unknown>): void {
  const arrayKey = ["response", "data", "results", "sessions", "history"].find((key) => Array.isArray(filtered[key]));
  const filteredCount = arrayKey && Array.isArray(filtered[arrayKey]) ? filtered[arrayKey].length : undefined;
  if (filteredCount === undefined) {
    if (filtered.summary && typeof filtered.summary === "object" && !Array.isArray(filtered.summary)) {
      rewriteSummary(filtered.summary as Record<string, unknown>, countKeptRows(filtered));
    }
  } else {
    for (const key of Object.keys(original)) {
      if (TOTAL_KEYS.has(normalizeKey(key)) && typeof original[key] === "number") {
        filtered[key] = filteredCount;
      }
    }
    if (filtered.summary && typeof filtered.summary === "object" && !Array.isArray(filtered.summary)) {
      rewriteSummary(filtered.summary as Record<string, unknown>, filteredCount);
    }
  }
  for (const [key, child] of Object.entries(filtered)) {
    const source = original[key];
    if (child && typeof child === "object" && !Array.isArray(child) && source && typeof source === "object" && !Array.isArray(source)) {
      rewriteTotals(source as Record<string, unknown>, child as Record<string, unknown>);
    }
  }
}

function chargingTotalValue(value: unknown): boolean {
  if (typeof value === "number" && Number.isFinite(value)) {
    return true;
  }
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value));
}

function rewriteSummary(summary: Record<string, unknown>, filteredCount: number): void {
  for (const [key, value] of Object.entries(summary)) {
    if (TOTAL_KEYS.has(normalizeKey(key)) && chargingTotalValue(value)) {
      summary[key] = filteredCount;
    }
  }
}

function countKeptRows(filtered: Record<string, unknown>): number {
  for (const key of ["response", "data", "results", "sessions", "history"]) {
    if (Array.isArray(filtered[key])) {
      return filtered[key].length;
    }
    if (key in filtered && filtered[key] == null) {
      return 0;
    }
  }
  if (filtered.response && typeof filtered.response === "object" && !Array.isArray(filtered.response)) {
    return countKeptRows(filtered.response as Record<string, unknown>);
  }
  return 0;
}
