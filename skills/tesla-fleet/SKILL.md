---
name: tesla-fleet
description: Use Tesla Fleet MCP tools to inspect vehicles, charging, and energy sites, and to send gated vehicle commands.
---

# Tesla Fleet

Confirm `tesla_status` first. Prefer `fleet_summary`, `get_vehicle_snapshot`, or `get_vehicle_data_cached`. A snapshot is fresh only for `TESLA_FRESH_MAX_AGE_MS` (default 2 minutes); otherwise the server re-reads free cached data and never wakes the car. Use live `get_vehicle_data` only while online. Location is `get_vehicle_location` only.

Reads need no confirmation. Ordinary commands need `confirm: true`. Sensitive tools also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1`. `TESLA_READ_ONLY=1` blocks every write. Ask before confirming unlock, trunk, drive, window vent, Sentry off, or erase. Tool tier, wake, billing, and proxy flags live in the coded metadata table. Never echo tokens, secrets, or private keys. Use `wake_up` only when the user explicitly wants the car awake.
