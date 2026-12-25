# Changelog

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
