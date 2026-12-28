# Tesla Fleet MCP

A Tesla Fleet API Agent Plugin and MCP server that reads vehicle data and sends signed commands through official `tesla-http-proxy`.

## How it works

The server speaks MCP over stdio or Streamable HTTP. Reads go to the regional Tesla Fleet API. Commands that need Vehicle Command Protocol signing go to `tesla-http-proxy` at `TESLA_PROXY_URL`. If a signed command is required and the proxy is missing, the tool returns `proxy_required`.

Cached reads use Tesla's last-reported `vehicle_data_cached` payload and never wake the car. A snapshot counts as fresh only when Tesla telemetry timestamps (`vehicle_state`, `charge_state`, `climate_state`, and `block_timestamps`) are at most `TESLA_FRESH_MAX_AGE_MS` old (default `120000`, 2 minutes). If those timestamps are missing, freshness falls back to `fetched_at`. Stale snapshots are refreshed with free `vehicle_data_cached`, or with live `vehicle_data` when the car is already online and the daily cap allows it. The server never wakes a car automatically or on a schedule. Location is available only through `get_vehicle_location`.

`GET /api/1/vehicles` and `vehicle_data_cached` are not billed. Live `vehicle_data`, commands, and wakes are billed. `TESLA_LIVE_READ_DAILY_CAP` defaults to 20 live reads per UTC day. Failed live reads refund the reserved cap slot. The optional poller stays off unless `TESLA_POLLER=1` and never calls `wake_up`.

Vehicle identity is cached for `TESLA_VEHICLE_IDENTITY_TTL_MS` (default 20 minutes). Online/asleep state uses the shorter `TESLA_VEHICLE_LIST_TTL_MS` window (default 45 seconds). Commands reuse that cache instead of listing vehicles after every write.

| Read | Source | Wakes the car | Billed by Tesla |
| --- | --- | --- | --- |
| `get_vehicle_data_cached`, `get_vehicle_snapshot` | Last cached subset, refreshed when older than 2 minutes | No | No |
| `get_vehicle_data` | Live `vehicle_data` while online. Compact JSON by default; `raw: true` returns the full payload | No | Yes |
| `get_vehicle_location` | Live `vehicle_data` with `location_data` | No | Yes |

## Safety tiers

The coded tool metadata table is the source of truth for tier, sensitivity, wake, billing, proxy, and MCP annotations. `TESLA_BLOCKED_COMMANDS` and per-client `blocked_commands` must name registered tools; unknown names refuse startup.

| Tier | Tools | Gate |
| --- | --- | --- |
| `read` | `list_vehicles`, `get_vehicle`, `get_vehicle_data`, `get_vehicle_data_cached`, `get_vehicle_snapshot`, `get_vehicle_location`, `get_api_usage`, `fleet_status`, `mobile_enabled`, `nearby_charging_sites`, `recent_alerts`, `release_notes`, `service_data`, `service_history`, `service_history_visit`, `share_invites`, `vehicle_specs`, `warranty_details`, `drivers`, `fleet_telemetry_config_get`, `fleet_telemetry_error_vins`, `fleet_telemetry_errors`, `eligible_subscriptions`, `eligible_upgrades`, `options`, `user_me`, `user_region`, `user_feature_config`, `user_orders`, `charging_history`, `charging_invoice`, `charging_sessions`, `energy_products`, `energy_live_status`, `energy_site_info`, `energy_site_status`, `energy_charger_live_status`, `energy_backup_time_remaining`, `energy_tariff_rate`, `energy_calendar_history`, `energy_charge_history`, `partner_public_key`, `partner_telemetry_errors`, `tesla_status`, `fleet_summary`, `check_trip_readiness`, `check_overnight_readiness`, `estimate_charge_time`, `get_api_budget_report`, `get_charging_summary`, `get_command_audit_log` | No confirmation |
| `command` | `energy_backup_reserve`, `energy_operation_mode`, `energy_storm_mode`, `energy_time_of_use_settings`, `energy_off_grid_vehicle_charging_reserve`, `energy_grid_import_export`, `prepare_for_departure`, `secure_vehicle`, `prepare_drive`, `wake_up`, `navigation_request`, `navigation_gps_request`, `navigation_sc_request`, `navigation_waypoints_request`, `media_toggle_playback`, `media_next_track`, `media_prev_track`, `media_next_fav`, `media_prev_fav`, `media_volume_down`, `media_volume_up`, `adjust_volume`, `auto_conditioning_start`, `auto_conditioning_stop`, `set_temps`, `set_preconditioning_max`, `set_cabin_overheat_protection`, `set_cop_temp`, `set_climate_keeper_mode`, `remote_seat_heater_request`, `remote_seat_cooler_request`, `remote_auto_seat_climate_request`, `remote_steering_wheel_heater_request`, `remote_steering_wheel_heat_level`, `set_bioweapon_mode`, `remote_auto_steering_wheel_heat_climate_request`, `charge_start`, `charge_stop`, `charge_port_door_close`, `set_charge_limit`, `set_charging_amps`, `charge_standard`, `charge_max_range`, `set_scheduled_charging`, `set_scheduled_departure`, `add_charge_schedule`, `remove_charge_schedule`, `add_precondition_schedule`, `remove_precondition_schedule`, `door_lock`, `sun_roof_control`, `flash_lights`, `honk_horn`, `set_sentry_mode`, `guest_mode`, `remote_boombox`, `schedule_software_update`, `cancel_software_update`, `set_vehicle_name`, `upcoming_calendar_entries` | `confirm: true` |
| `sensitive` | `share_invite_create`, `share_invite_redeem`, `share_invite_revoke`, `drivers_remove`, `fleet_telemetry_config_create`, `fleet_telemetry_config_delete`, `partner_register`, `charge_port_door_open`, `door_unlock`, `actuate_trunk`, `window_control`, `set_valet_mode`, `reset_valet_pin`, `speed_limit_activate`, `speed_limit_deactivate`, `speed_limit_set_limit`, `speed_limit_clear_pin`, `speed_limit_clear_pin_admin`, `parental_controls_activate`, `parental_controls_deactivate`, `parental_controls_enable_setting`, `parental_controls_set_speed_limit`, `parental_controls_clear_pin_admin`, `trigger_homelink`, `remote_start_drive`, `set_pin_to_drive`, `reset_pin_to_drive_pin`, `clear_pin_to_drive_admin`, `erase_user_data` | `TESLA_ALLOW_SENSITIVE_COMMANDS=1` and `confirm: true` |

`sun_roof_control` with `state: "vent"` and `set_sentry_mode` with `on: false` are also sensitive. Workflow reads never wake the car. Compound writes pre-flight every underlying command with the same gates as the individual tools, then stop on the first car-side failure. Pre-flight is atomic; execution is not.

`TESLA_READ_ONLY=1` hard-blocks every write. `TESLA_BLOCKED_COMMANDS` is a comma-separated list of MCP tool names that stay blocked even when sensitive commands and `confirm: true` are allowed. Per-client `blocked_commands` on `MCP_AUTH_TOKENS` entries is unioned with that global list. Per-client `allow_sensitive_commands` can only restrict. Optional per-client `live_read_daily_cap` can only tighten `TESLA_LIVE_READ_DAILY_CAP`. Ask the operator before setting `confirm: true`.

`prepare_drive` checks cached range, optionally preconditions, then sends a destination. `get_charging_summary` rolls up charging history with cached charge state. MCP clients can read `tesla://vehicles/summary` and the prompts `pre_drive_check`, `overnight_security_check`, and `charging_summary`.

## Tool coverage

The server registers 140 tools. Version 1.4.0 adds `partner_register`, an `init` wizard, XDG config, VIN allowlists, toolset profiles, and an optional telemetry receiver.

- `share_invite_redeem` is refused for any client with `allowed_vehicles`, because the vehicle behind an invite code is unknown until Tesla accepts it. `share_invite_create` returns the share link to the caller; it is never written to logs or the audit log.
- `fleet_telemetry_config_create` needs every VIN in `vins` to be allowed, and goes through `tesla-http-proxy` when `TESLA_PROXY_URL` is set so the proxy can sign the config.
- Proxy support varies by release. The pinned `tesla/vehicle-command:0.4.1` image does not handle the `parental_controls_*` commands, and no current release handles `remote_auto_steering_wheel_heat_climate_request`.
- The four `navigation_*` commands and `upcoming_calendar_entries` always go to the Fleet REST API, even when `TESLA_PROXY_URL` is set. The proxy also does not handle `sun_roof_control` or `remote_steering_wheel_heat_level`; those still go to it.
- `nearby_charging_sites` counts as a billed device data call in `get_api_usage`. Energy calls are not counted.
- On HTTP 429 the client waits for the longer of `Retry-After` and any `RateLimit-*-Reset` header. In-request GET retries stay capped at 5 seconds; the poller backs off for the full delay.

## Quick start

Node 22 or newer is required. Run `npx tesla-fleet-mcp init` or copy `.env.example` to `.env`. Config lives in `~/.config/tesla-fleet-mcp/config.json` or `TESLA_CONFIG_PATH`, mode `0600`, outside git. Precedence is CLI flags, then environment variables, then the XDG file, then fail-closed defaults. Never commit tokens, client secrets, VINs, or private keys.

A Tesla developer application, hosted public key, partner registration, and virtual-key pairing are required before commands work. Pairing and proxy setup are in [docs/self-host.md](docs/self-host.md).

### Local stdio plugin

From a clone:

```bash
git clone https://github.com/akashnaren/tesla-fleet-mcp.git
cd tesla-fleet-mcp
npm ci
```

`npm ci` builds `dist/cli.js`. Point the host at `scripts/start-stdio.mjs`. `mcp.json` uses `${PLUGIN_ROOT}` and `${VAR}` placeholders.

The published [v1.0.0 plugin bundle](https://github.com/akashnaren/tesla-fleet-mcp/releases/download/v1.0.0/tesla-fleet-plugin-1.0.0.tgz) includes prebuilt `dist/` and production dependencies:

```bash
curl -fsSL -o tesla-fleet-plugin-1.0.0.tgz \
  https://github.com/akashnaren/tesla-fleet-mcp/releases/download/v1.0.0/tesla-fleet-plugin-1.0.0.tgz
tar -xzf tesla-fleet-plugin-1.0.0.tgz
```

`npm run pack:plugin` writes the same layout under `artifacts/`.

### Self-hosted Streamable HTTP

Docker Compose on a Raspberry Pi or amd64 host is the primary path. Fly.io uses `fly.toml`. Railway uses the Dockerfile. Full steps, including Tailscale Funnel and Cloudflare Tunnel, are in [docs/self-host.md](docs/self-host.md).

```bash
cp .env.example .env
# Put tls-cert.pem and mode 0600 tls-key.pem and fleet-key.pem in ./config
docker compose up --build -d
curl -fsS http://127.0.0.1:3000/healthz
```

Compose reads secrets from `.env` and starts MCP with `tesla-http-proxy`. The image runs as `node`. The server binds `127.0.0.1` unless `MCP_BIND_HOST` is set. Compose sets `MCP_BIND_HOST=0.0.0.0` inside the container and still publishes `127.0.0.1:3000`. Put reverse-proxy and Funnel hostnames in `MCP_ALLOWED_ORIGINS`. Authenticate `/mcp` with a bearer token of at least 16 characters. `/healthz` reports process readiness and proxy reachability. Key generation and OAuth are in [docs/self-host.md](docs/self-host.md).

```bash
MCP_AUTH_TOKENS=[{"id":"family-phone","token":"replace-with-16plus-chars","read_only":true},{"id":"owner-laptop","token":"replace-with-another-16plus","allow_sensitive_commands":false}]
```

## Repository layout

| Path | Contents |
| --- | --- |
| [`src/`](src/) | MCP server, Fleet API client, OAuth helper, safety gates, and transports |
| [`scripts/`](scripts/) | Stdio launcher, plugin validation, and plugin packaging |
| [`docs/self-host.md`](docs/self-host.md) | OAuth helper, `tesla-http-proxy`, and self-hosting |
| [`docker-compose.yml`](docker-compose.yml) | MCP, `tesla-http-proxy`, and key-setup services |
| [`Dockerfile`](Dockerfile) | Streamable HTTP image used by Compose, Fly.io, and Railway |
| [`fly.toml`](fly.toml) | Fly.io volume and HTTP service config |
| [`SECURITY.md`](SECURITY.md) | Token hygiene, confirmation gates, and vulnerability reporting |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes |

Run `npm test` to run the test suite.
