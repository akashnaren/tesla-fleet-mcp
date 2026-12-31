# Changelog

## 1.5.2 (upcoming)

### Breaking

- `get_charging_summary.charging_minutes` keeps its name but now means the sum of session start-to-stop durations and can be `null`. The previous billed-tier minute total is `billed_minutes`.

### Added

- Optional longevity telemetry, off unless `TESLA_LONGEVITY=1`. Configured fields and intervals stay under a 374,999-signal monthly cap sized for 24 hours a day and 31 days. Cars terminate mTLS on the pinned `tesla/fleet-telemetry` server. This process subscribes to the local MQTT hop from 7 AM to 8 PM Pacific.

### Fixed

- Live Tesla API reads now increment `TESLA_LIVE_READ_DAILY_CAP` once per upstream call. Cached hits, `GET /api/1/vehicles`, and `vehicle_data_cached` stay uncounted. The count persists in the usage file, including `/data/usage.json` in Docker, and concurrent processes serialize updates.
- The automatic telemetry stop still reads and deletes `fleet_telemetry_config` when the daily live-read cap is reached or the usage lock times out. Token, scope, and 401 refresh failures before a successful Tesla response do not consume quota. Usage flush merges counts under the lock, and a 5 second lock timeout refuses the read.
- Live reads fail closed on any usage-lock error. Background usage writes take the lock and merge. Recovery only raises counts. A usage file without a schema marker is migrated only when it matches the #44 writer shape; `{}`, missing keys, and invalid counts stay refused for the rest of that UTC day. A 401 retry that then fails token or scope checks releases the reserved slot.
- `charging_history` rejects `pageSize` above 50. Tesla's charging-history endpoint rejects larger pages. `get_charging_summary` and invoice allowlist paging already request 50. `charging_sessions` uses `limit`/`offset`; Tesla publishes no maximum for that `limit`, so it is unchanged.
- `auth exchange` and `init` accept a pasted callback URL with or without a scheme, or a bare `code`/`state` query. A paste that includes `state` is accepted only when that state matches exactly.
- A pasted callback URL, including a scheme-less `localhost:PORT/callback?...` or `host/path?...` URL, is rejected when `state` is missing. A bare authorization code with no URL is unchanged.
- A protocol-relative callback `//host/callback?...` is treated as a URL, so `state` is required. A paste that includes `state` more than once is rejected.
- `get_charging_summary` reports `charging_minutes_partial` and `charging_minutes_missing` when some sessions lack a valid span. Session duration is capped at 31 days (`charging_minutes_cap` 44640). Timestamps with no time zone are read as UTC.
- `charging_history` and `charging_sessions` add `has_more` and `truncated` when Tesla's page is incomplete, without exposing an unfiltered total under an allowlist. History paging uses `(pageNo-1)*pageSize + rows returned`, including the default page size. String totals and `data: null` totals are rewritten to the kept row count under an allowlist. The charging filter also drops leftover metadata from a bare top-level other-car object and from an unidentified metadata wrapper.
- `get_charging_summary` counts kWh from `usageBase` on kWh-priced fees, and adds `usageTier1-4` only when a `rateTier` is greater than 0. Otherwise those tier usages are reported as `billed_minutes`. `charging_minutes` is the sum of `chargeStopDateTime` minus `chargeStartDateTime` for sessions with a valid non-negative span; missing, invalid, or negative spans are skipped, and `charging_minutes` is `null` when no session has a valid span. Sessions or fees with status `REFUNDED` are excluded from billed and net cost and reported as `refunded_cost`. When every collected fee is refunded, `billed_cost` is `0`. Totals `totalDue` per `currencyCode` rounded to that currency's minor unit, uses `chargingPackage.energyApplied` only when fees have no kWh, and pages until `totalResults` or a repeated page. Session dedupe uses the vehicle and `sessionId` only when a session id is present. A VIN-less row is matched by `vehicle_id` to its car, or to the selected car when it has no vehicle id. Summary `truncated` is true whenever paging stops before Tesla's reported total. With an allowlist, one charging filter drops any object whose subtree names a disallowed VIN or vehicle id, keeps a top-level record only when it positively matches an allowed car, and reports only the rows returned. Nested `fees[]` and `invoices[]` stay on a kept record when that subtree names no disallowed car. Charging invoice lookup keeps paging while the response says more rows remain.
- When longevity is on, the optional bearer ingest path refuses an empty `TESLA_ALLOWED_VINS` and never stores a VIN outside that list.
- A failed telemetry-config delete at the 90% stop is retried with bounded backoff. The stop flag clears at 00:00 UTC on the first of the month.
- After four failed delete attempts, the next stop round waits through a persisted cooldown from 15 minutes up to 6 hours. A timer retries the pending stop without waiting for new telemetry, including after a restart or a UTC month rollover. The stop is recorded against the month the 90% threshold was hit.
- Concurrent telemetry-stop triggers join one in-flight round. A pending stop with an empty allowlist stays pending and is not reported as stopped. A successful stop resets the failed-round count. During cooldown the Tesla telemetry config stays active and keeps billing.
- The HTTP server, any server with longevity on, and any server with `TESLA_TELEMETRY_MQTT_URL` set holds `BEGIN IMMEDIATE` on `instance-lock.sqlite` in the data directory so a second such server on the same directory fails fast. A process that can run a telemetry stop round refuses that round unless it holds the lock. Stdio servers with longevity off and no MQTT URL do not take that lock. SQLite releases the lock if the holder dies. Refresh-token rotation takes `BEGIN IMMEDIATE` on `token-refresh-lock.sqlite` next to `TESLA_TOKENS_FILE`, re-reads the token file after the lock, and re-reads it again after `invalid_grant`. An empty-allowlist stop warning logs at most once per 10 minutes and reports how many later warnings were suppressed. The pending stop is persisted before the first delete round. An expired pending stop runs in the background so startup and ingest are not blocked by a slow Tesla API. Shutdown finishes in 5 seconds or less, flushes snapshots first, and leaves an unfinished stop pending.
- When Tesla returns a refresh token, it is written to `TESLA_TOKENS_FILE` atomically under the refresh lock before expiry or other parsing. A crash after Tesla rotates the token still loses the new token if it happens before the response arrives, or after the response arrives and before the first write finishes.
- A pending snapshot file that is valid JSON but not a snapshot list is quarantined.
- A pending snapshot file whose top level is JSON null or any non-object is quarantined instead of crashing startup.
- Cached and snapshot `age_ms`/`stale` use the oldest Tesla block timestamp. `cache_age_ms` keeps the local record age.
- Cached snapshots expose `tpms_timestamp`, the four `tpms_last_seen_pressure_time_*` fields, and reuse the last live odometer with `odometer_age_ms` when Tesla's cached subset omits it.
- Empty `service_data` and unknown service-visit IDs return documented errors.
- `vehicle_specs` and charging tools return `missing_scope` when the token lacks the required scope.
- `scripts/print-authorize-url.mjs` and `auth url` print a re-consent authorize URL that requests `vehicle_charging_cmds`. They never print tokens or the client secret.
- Stored last-live odometer is kept unless a newer reading is greater than or equal to it. A smaller cached odometer does not replace it.
- A 404 from `service_data` returns `service_data_not_found`.
- `stale` means car data older than 2 minutes (`TESLA_FRESH_MAX_AGE_MS`, default 120000).
- Stored odometer recency uses Tesla's data timestamp when present. Live readings with no Tesla timestamp still fall back to local write time.
- `tesla-fleet-mcp odometer reset --reset --vehicle VIN --miles MILES` replaces a stored high odometer after a genuine cluster change. Cached reads never trigger that path.
- The call-friction HMAC key is created with exclusive create so concurrent first runs share one complete `0600` key.
- Tesla odometer timestamps more than 5 minutes in the future are dropped and logged as `odometer_timestamp_future`.
- A cached odometer reading with no Tesla timestamp never replaces a stored value.
- `odometer reset` requires `--vehicle`, accepts only a plain decimal `--miles`, writes a hashed audit row, refuses `TESLA_READ_ONLY=1`, and invalidates the cached snapshot odometer.
- After a reset, cached readings cannot replace the stored odometer until the first live reading clears the per-VIN reset marker.
- Snapshots always show the stored odometer, including after a reset and the first live read. Cached odometer values the store rejected are replaced before a snapshot is persisted.
- The first live reading after a reset replaces the stored value even when it is lower, but only when its Tesla timestamp is valid and not earlier than the reset. A decrease writes an audit row. A missing, future, or earlier timestamp keeps the marker and logs `odometer_reset_live_rejected` with no values.
- `odometer reset --miles` rejects leading or trailing whitespace. Overridden snapshot values are labeled `overridden`. Reset audit rows are kept for 90 days.
- Startup rewrites the snapshot file when reconciliation changes a stored odometer. Snapshot writes take a cross-process lock, keep mode `0600`, and steal a lock whose holder pid is gone.
- The first live reading after a reset is rejected when it is `0` after a positive reset, or when it drops by more than 10% of the reset value. The marker stays, an audit row is written, and the server logs `odometer_reset_live_implausible` with no values. An accepted first live read writes the audit row, stored value, and marker clear in one SQLite transaction.
- If `odometer reset` saves the SQLite value and then times out on the snapshot lock, the CLI says the reset was saved and the snapshot will catch up. Stale snapshot-lock takeover is exclusive. Stop the old service before starting a new version, because older versions do not take the lock.
- Snapshot writes serialize with `BEGIN IMMEDIATE` on `snapshot-lock.sqlite`, separate from the call-friction store. The server retries a busy lock asynchronously for up to 5 seconds and does not block the event loop. Deferred snapshots retry in the background and, if still unwritten at shutdown, are saved to `snapshots.json.pending` and replayed at startup. The CLI may keep a blocking 5 second wait. PID lock files are gone. A deferred snapshot reset prints `{"snapshot":"deferred"}` and exits `3`. Workflow tools that read a cached snapshot include `snapshot: "written"`, `"deferred"`, or `"pending_retry"`. Startup and a successful lock remove snapshot temp files older than 60 seconds.
- A deferred `odometer reset` waits once for the snapshot lock. Shutdown writes `snapshots.json.pending` if the lock is not free within 1 second. Cached snapshot reads do not wait on the write lock and read the last committed snapshot file. A pending replay with the same timestamp keeps the on-disk snapshot.

## 1.5.1 (upcoming)

### Added

- Redacted per-tool call-friction SQLite log and read-only `get_call_friction_log`. Raw args, tokens, and Authorization headers are never stored.

### Fixed

- `list_vehicles` and snapshot-all `structuredContent` use `{vehicles}` and `{snapshots}`.
- `print-config` reads XDG config and does not invent `TESLA_READ_ONLY=1`.
- Oversized HTTP bodies return 413 instead of resetting the connection.
- `tesla_status` `structuredContent` stays under 3,500 bytes.
- Call-friction size prune checkpoints and vacuums inside the loop so rows remain and the store shrinks toward 35 MB.
- `args_hash` uses HMAC-SHA256 with a per-install key stored in the token directory, mode `0600`.
- Call-friction size prune starts at the 40 MB watermark in daytime and in the 8 PM–7 AM PT rest window.
- SQLite DB, WAL, and SHM files are mode `0600`.
- Friction-log `error_code` is no longer redacted as a secret `code` field.

### Changed

- Rollback steps live in `docs/rollback.md`.

## 1.5.0 (upcoming)

### Added

- `tesla-fleet-mcp doctor` checks config permissions, env precedence, proxy and OAuth reachability, and VIN allowlist sanity.
- `tesla-fleet-mcp print-config` prints Claude Desktop, Cursor, and ChatGPT/Codex snippets with secrets redacted.
- MCP registry `server.json` matching the packaged version.
- Structured MCP errors with `code`, `message`, `hint`, and `retryable`.
- `structuredContent` on key read and status tools.
- Labeled units for `% SoC`, miles, km, °C, and °F on cached and compact vehicle reads.

### Fixed

- `init --allowed-vins=VIN` and other `--flag=value` forms parse the same as the space-separated form.
- Leak check also flags tailnet hostnames and IDs.

### Changed

- README is a short onboard path. Safety, setup, and tool tables moved to `docs/`.
- When exactly one allowed car is on the account, vehicle tools can omit `vehicle` or `vin`.

## 1.4.0 (upcoming)

### Added

- `tesla-fleet-mcp init` writes an XDG config file with mode `0600`.
- Config precedence: CLI flags, environment variables, XDG file, then defaults. `TESLA_ALLOWED_VINS`, `TESLA_DEFAULT_VIN`, and `TESLA_TOOLSETS` are supported.
- Per-token `toolsets` on MCP bearer profiles.
- Optional authenticated Fleet Telemetry receiver at `/telemetry`, off by default.
- `partner_register` for `POST /api/1/partner_accounts`.
- `scripts/check-leaks.mjs` in `npm test` and `prepack`.
- Compact `vehicle_data` JSON by default, with `raw: true` for the full payload.

### Changed

- HTTP binds `127.0.0.1` unless `MCP_BIND_HOST` is set. Docker Compose sets `0.0.0.0` in the container and still publishes `127.0.0.1:3000`.
- `/healthz` checks Host and `tesla-http-proxy` reachability.
- Docker image runs as `node`. Compose health-checks MCP `/healthz` and proxy TLS, and copies proxy keys as mode `0600`.
- Wake calls use a shorter timeout and exponential backoff, capped under 15 seconds of waiting.
- Identical in-flight Fleet GET requests are coalesced.
- `GET /api/1/vehicles` follows pagination.

### Security

- POSIX startup warns when config or token files are looser than `0600`.
- Failed bearer auth is limited per IP and per presented token prefix.
- Logs and MCP errors redact tokens, secrets, and stack traces.

## 1.3.0 (upcoming)

### Fixed

- `remote_seat_heater_request` sends `seat_position` instead of `heater`, which Tesla rejected with HTTP 400.
- Navigation commands and `upcoming_calendar_entries` failed through `tesla-http-proxy`. They now go straight to the regional Fleet REST API with the user's OAuth token, including from compound workflows.
- `remote_seat_cooler_request` and `remote_auto_seat_climate_request` accept seat `2` (front right); Tesla numbers front left `1` and front right `2`.
- `remote_seat_heater_request` accepts the documented seats `6` to `8`.

### Added

- `service_history` and `service_history_visit`.
- `media_volume_up`, `remote_auto_steering_wheel_heat_climate_request`, `speed_limit_clear_pin_admin`, and the `parental_controls_*` commands.
- `drivers_remove`, `share_invite_create`, `share_invite_redeem`, and `share_invite_revoke`. All are sensitive. Redeem is refused for vehicle-allowlisted clients.
- `fleet_telemetry_config_create`, `fleet_telemetry_config_delete`, and `fleet_telemetry_error_vins`.
- `energy_site_status`, `energy_charger_live_status`, `energy_backup_time_remaining`, and `energy_tariff_rate`.
- `charge_schedule_data` and `preconditioning_schedule_data` vehicle_data endpoints.
- `start_enabled` and `end_enabled` on `add_charge_schedule`, derived from the supplied times when omitted.
- Query parameters: `count`, `detail`, `radius` on `nearby_charging_sites`; `language`, `staged` on `release_notes`; `page`, `per_page` on `share_invites`.

### Changed

- `navigation_gps_request` and `navigation_sc_request` send `order: 1` when it is omitted.
- `set_bioweapon_mode` and `set_preconditioning_max` send `manual_override: false`, and `set_cabin_overheat_protection` sends `fan_only: false`, when omitted.
- `nearby_charging_sites` is counted as a billed device data call.
- HTTP 429 delays honor `RateLimit-*-Reset` headers alongside `Retry-After`.
- Command latency records the measured `resolve_ms`.
- `tools/list` omits annotation hints that equal their defaults or do not apply, and uses shorter descriptions.

## 1.2.0 (upcoming)

### Changed

- Vehicle identity is cached separately from short-lived online/asleep state. Commands no longer invalidate the vehicle list or refetch `GET /vehicles` after every write.
- `wake_up` checks state with exactly one fresh `GET /vehicles` and never skips on cached state. Compound workflows with `wake_if_asleep` also plan from a fresh state. They poll lightweight vehicle state after wake until the car is online.
- Lock, unlock, and charge redundant-action checks use only a fresh in-memory snapshot. `actuate_trunk` with `intent` still reads `vehicle_data_cached` when that snapshot is missing or stale.
- Live `vehicle_data` fallbacks request only the needed endpoints. Tesla HTTP and proxy calls reuse keep-alive connections.
- Usage and audit writes stay authoritative in memory and flush asynchronously, with bounded retries after a failed write and a flush on shutdown, including when a stdio client closes stdin.
- OAuth access tokens refresh in the background before expiry, and partner tokens are cached until shortly before expiry.

## 1.1.0 (upcoming)

### Added

- `prepare_drive` compound helper with the same confirm, pre-flight, and wake gates as other compound writes.
- `get_charging_summary` for charging-history totals plus cached state of charge and time-to-limit.
- `get_command_audit_log` plus an append-only redacted write-command audit log.
- MCP resource `tesla://vehicles/summary` and prompts `pre_drive_check`, `overnight_security_check`, and `charging_summary`.
- Optional per-client `live_read_daily_cap` that can only tighten the global cap.
- OAuth refresh health on `tesla_status` without token or secret material.

### Changed

- Snapshot, usage, and audit files use atomic temp-file writes with `fsync` and rename, and recover from truncated JSON on boot.
- Concurrent OAuth refreshes share one in-flight promise.
- HTTP and stdio shutdown drain in-flight work before exit.

## 1.0.0 (upcoming)

Initial public release of the Tesla Fleet MCP Agent Plugin and server.

### Added

- Agent Plugin manifests, stdio and Streamable HTTP transports, and Fleet API tools with safety gates.
- OAuth helper CLI, token-file rotation, and official `tesla-http-proxy` command signing.
- Optional cached-data poller, billed-call meter, and operator snapshot webhook.
- Zero-wake workflow tools for fleet summary, trip and overnight readiness, charge-time estimates, and API budget, plus pre-flighted `prepare_for_departure` and `secure_vehicle`.
- `tesla-fleet-mcp client add|list|revoke` for `MCP_AUTH_TOKENS_FILE`.
- Docker Compose path for Raspberry Pi and other hosts.

### Changed

- `tools/list` omits per-tool `outputSchema` and other listing bulk, and tool results no longer duplicate payloads in `structuredContent`.
- Snapshot freshness uses Tesla telemetry timestamps when present, falling back to `fetched_at` only when Tesla timestamps are missing.
- `secure_vehicle` never issues a live `location_data` read. Window close uses caller `lat`/`lon` or a fresh cached location, otherwise it skips with a status note.
- Idempotent command skips ignore stale snapshots when a cache refresh fails.
- `actuate_trunk` refuses a blind toggle when `intent` is set and trunk state is unknown.
- Snapshots older than `TESLA_FRESH_MAX_AGE_MS` (default 2 minutes) are refreshed from `vehicle_data_cached` without waking the car.
- `get_vehicle_data_cached` no longer returns a duplicate `raw` payload. Tool results use compact JSON.
- Unknown `TESLA_BLOCKED_COMMANDS` or per-client `blocked_commands` names refuse startup.
- Failed live `vehicle_data` calls refund the reserved daily-cap slot. Tesla HTTP 408 is reported as `vehicle_offline`.
- Safety, snapshot, OAuth, and proxy notes now live in `README.md` and `docs/self-host.md`.
- Fresh checkouts can start the stdio plugin through `scripts/start-stdio.mjs`. `npm ci` runs `prepare` and builds `dist/cli.js`. The launcher rebuilds when `dist/` is missing and prints an actionable error when `node_modules` is missing.
- Release packaging writes a self-contained plugin bundle with prebuilt `dist/` and production dependencies.
- `tesla_status` treats HTTP 403 from `tesla-http-proxy` `/healthz` as TLS reachability and explains that the proxy has no `/healthz` endpoint.
- Node requirement is 22+, matching CI and the Docker image.
- HTTP responses send nosniff, no-store, and no-referrer headers. Auth-failure rate-limit buckets are memory-bounded. Read-only Fleet GET calls retry transient 429/502/503/504 and network errors; mutating commands are not auto-retried.
- Per-client `allow_sensitive_commands` can only restrict. A client token can no longer enable sensitive commands when `TESLA_ALLOW_SENSITIVE_COMMANDS` is off.
- `npm run verify` runs Z3 invariant checks in CI. Verification dependencies stay out of the production image and plugin tarball.
- Compose pins `tesla/vehicle-command` to `0.4.1` by digest. The MCP image and Compose service health-check `/healthz`.
