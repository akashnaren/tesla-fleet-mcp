---
name: tesla-fleet
description: Use Tesla Fleet MCP tools to inspect vehicles, charging, and energy sites, and to send gated vehicle commands.
---

# Tesla Fleet

Confirm `tesla_status` first. Prefer `fleet_summary`, `get_vehicle_snapshot`, or `get_vehicle_data_cached`. A snapshot is fresh only for `TESLA_FRESH_MAX_AGE_MS` (default 2 minutes) using Tesla telemetry timestamps when present; otherwise the server re-reads free cached data and never wakes the car. Use live `get_vehicle_data` only while online. Location is `get_vehicle_location` only.

Pass `vehicle` or `vin` as a VIN, nickname, exact display name, or case-insensitive substring. If omitted, the HTTP client's `default_vehicle` is used, then `TESLA_DEFAULT_VEHICLE`. If exactly one allowed car remains, that car is used. If the selector matches more than one vehicle, stop and ask for a VIN. A per-client `allowed_vehicles` list further restricts every vehicle-scoped tool.

Reads need no confirmation. Ordinary commands need `confirm: true`. Sensitive tools also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1`. `TESLA_READ_ONLY=1` blocks every write. Ask before confirming unlock, trunk, drive, window vent, Sentry off, driver or invite changes, telemetry, parental controls, or erase. Tool tier, wake, billing, and proxy flags live in the coded metadata table. Never echo tokens, secrets, or private keys. Use `wake_up` only when the user explicitly wants the car awake.
