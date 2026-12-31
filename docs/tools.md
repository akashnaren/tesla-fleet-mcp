# Tools and reads

The server registers 141 tools. Version 1.5.1 adds a redacted call-friction log and `get_call_friction_log`.

## Reads

| Read | Source | Wakes the car | Billed by Tesla |
| --- | --- | --- | --- |
| `get_vehicle_data_cached`, `get_vehicle_snapshot` | Last cached subset, refreshed when older than 2 minutes | No | No |
| `get_vehicle_data` | Live `vehicle_data` while online. Compact JSON by default; `raw: true` returns the full payload | No | Yes |
| `get_vehicle_location` | Live `vehicle_data` with `location_data` | No | Yes |

A snapshot is fresh only when Tesla telemetry timestamps are at most `TESLA_FRESH_MAX_AGE_MS` old (default 2 minutes). `stale` means car data older than 2 minutes. `age_ms` and `stale` use the oldest charge, climate, gui, or vehicle-state timestamp. `cache_age_ms` is the local cache-record age. Snapshots also expose `tpms_last_seen_pressure_time_fl`, `tpms_last_seen_pressure_time_fr`, `tpms_last_seen_pressure_time_rl`, and `tpms_last_seen_pressure_time_rr` when Tesla includes them. `tpms_timestamp` is the oldest of those last-seen times. Tesla `vehicle_data_cached` often omits odometer; cached and snapshot reads then reuse the last live odometer from the local SQLite store and report `odometer_recorded_at` plus `odometer_age_ms`. Stored odometer recency uses Tesla's data timestamp when present. A Tesla timestamp more than 5 minutes in the future is dropped and logged as `odometer_timestamp_future`. A cached reading with no Tesla timestamp never replaces a stored value. Live readings with no Tesla timestamp still fall back to local write time. A stored high odometer stays in place until `tesla-fleet-mcp odometer reset --reset --vehicle VIN --miles MILES` replaces it. `--miles` must be a plain decimal, `--vehicle` is required, and `TESLA_READ_ONLY=1` refuses the reset. Cached reads never trigger that reset. After a reset, cached readings cannot replace the stored value until the first live reading. The first live reading after a reset is rejected when it is `0` after a positive reset, or when it drops by more than 10% of the reset value; the marker stays and the server logs `odometer_reset_live_implausible` with no values. Snapshots always show the stored odometer. An overridden stored value is labeled `overridden`. The server never wakes a car automatically or on a schedule.

`GET /api/1/vehicles` and `vehicle_data_cached` are not billed. Live `vehicle_data`, commands, and wakes are billed. `TESLA_LIVE_READ_DAILY_CAP` defaults to 20 live Tesla API reads per UTC day. Cached hits, the vehicle list, and `vehicle_data_cached` do not count.

Cached and live vehicle payloads include a `units` object with `% SoC`, miles, km, °C, and °F. Original Tesla fields stay in place.

## Vehicle selection

Pass `vehicle` or `vin` as a VIN, nickname, or display name. If omitted, the client default is used, then `TESLA_DEFAULT_VEHICLE`. If exactly one allowed car remains, that car is used. Ambiguous selectors fail closed.

## Coverage notes

- `share_invite_redeem` is refused when a vehicle allowlist is set.
- `fleet_telemetry_config_create` needs every VIN in `vins` to be allowed.
- The pinned `tesla/vehicle-command:0.4.1` image does not handle `parental_controls_*`.
- Navigation commands and `upcoming_calendar_entries` go to the Fleet REST API even when `TESLA_PROXY_URL` is set.
- Key read and status tools return `structuredContent`. Errors include `code`, `message`, `hint`, and `retryable`.
- `get_call_friction_log` returns redacted call rows: server, tool, args hash, attempt index, error class, empty flag, and duration. Raw arguments are never stored.
- `service_data` is `GET /api/1/vehicles/{vin}/service_data`. An empty Tesla body returns `service_data_empty`. A 404 returns `service_data_not_found`.
- Cached and snapshot odometer always reuse the stored value when one exists. A smaller or older cached odometer does not replace the stored live value. A cached reading with no Tesla timestamp never replaces a stored value. After a reset, snapshot `odometer_source` is `overridden` until the first accepted live reading.
- `service_history_visit` needs a `service_visit_id` from `service_history`. Other IDs return `service_visit_not_found`. Tesla returns 403 when it has no ownership start date.
- `vehicle_specs` needs a partner token with `vehicle_specs`. Charging tools need `vehicle_charging_cmds`. A missing scope returns `missing_scope` without retrying. Re-consent with `tesla-fleet-mcp auth url` or `node scripts/print-authorize-url.mjs`. Enable Vehicle Charging Management on the Tesla developer app first.
