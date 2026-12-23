---
name: tesla-fleet
description: Use Tesla Fleet MCP tools to inspect vehicles, charging, and energy sites, and to send gated vehicle commands.
---

# Tesla Fleet

Use this skill when the user asks about a Tesla vehicle, charging, Powerwall/energy site, or account data available through Fleet API.

## Setup

1. Confirm `tesla_status` before other calls. It reports region, proxy reachability, and token expiry without printing secrets.
2. OAuth needs `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET`, and a refresh token from `TESLA_REFRESH_TOKEN` or `TESLA_TOKENS_FILE`. Prefer the token file. `auth exchange` writes that file and does not print the refresh token. Do not overwrite an existing token file.
3. Commands on most 2021+ vehicles need `TESLA_PROXY_URL` pointing at `tesla-http-proxy` and a paired virtual key (`https://www.tesla.com/_ak/<developer-domain>`). Use the existing Fleet command private key that matches the hosted public key. Do not generate a replacement key unless none exists; a new key requires publishing the matching public key first.
4. If a command fails because signing is required, tell the user to set `TESLA_PROXY_URL`. Do not retry unsigned.

## Vehicle selection

Pass `vehicle` as a VIN, exact display name, or case-insensitive substring such as `2023 Model Y`. If omitted, the current HTTP client's `default_vehicle` is used, then `TESLA_DEFAULT_VEHICLE`. If the selector matches more than one vehicle, stop and ask for a VIN. A per-client `allowed_vehicles` list further restricts every vehicle-scoped tool, including `fleet_status`, charging history, and charging sessions. Energy-site tools stay denied for that client unless the token sets `allow_energy: true`.

## Safety gates

- Reads never need confirmation.
- Navigation, climate, charging, and other normal commands need `confirm: true`.
- High-impact tools also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1` plus `confirm: true`. That includes `door_unlock`, `actuate_trunk`, `remote_start_drive`, `window_control`, `erase_user_data`, `trigger_homelink`, PIN-to-drive and valet commands, speed-limit PIN commands, `charge_port_door_open`, `sun_roof_control` with `state: "vent"`, and `set_sentry_mode` with `on: false`.
- `TESLA_READ_ONLY=1` blocks every write for every client. A per-client `read_only` profile can further restrict one token.
- Ask the user before setting `confirm: true`. Never unlock, open a trunk, start driving, vent windows, disable Sentry Mode, or erase user data unless the user explicitly requested that action.

## Tool habits

- Start with `fleet_summary`, `list_vehicles`, `get_vehicle_snapshot`, or `get_vehicle_data_cached`. Avoid polling live `vehicle_data`.
- Use `check_trip_readiness`, `check_overnight_readiness`, `estimate_charge_time`, and `get_api_budget_report` for zero-wake planning. Missing or stale cache is not ready.
- `prepare_for_departure` and `secure_vehicle` need `confirm: true`. Use `dry_run: true` to preview. They do not wake unless `wake_if_asleep: true`.
- `get_vehicle_data_cached` works while the car is asleep or offline and never wakes it. Location is not in that cache.
- Use `get_vehicle_data` only when the car is online, and pass endpoints such as `charge_state;climate_state`. Do not request `location_data` or `drive_state` through `get_vehicle_data`.
- Use `get_vehicle_location` for live location, and only when the car is online. A live `location_data` read shows a location-sharing icon on the car.
- Use `wake_up` only when the user explicitly wants the car awake for a command. The poller never wakes a car.
- Never echo tokens, client secrets, or private keys.
