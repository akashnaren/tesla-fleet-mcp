# Safety gates

Reads, ordinary commands, and high-impact commands use three tiers. A denylist can still block a named tool after those gates would otherwise allow it.

| Tier | When it applies | Gate |
| --- | --- | --- |
| `read` | Vehicle, account, charging, energy, and status reads | No confirmation |
| `command` | Ordinary writes such as climate, charging, and navigation | `confirm: true` |
| `sensitive` | High-impact writes listed below | `TESLA_ALLOW_SENSITIVE_COMMANDS=1` and `confirm: true` |

| Setting | Effect |
| --- | --- |
| default | Reads need no confirmation. Commands need `confirm: true`. |
| `TESLA_ALLOW_SENSITIVE_COMMANDS=1` | Allows high-impact commands when `confirm: true`: `door_unlock`, `actuate_trunk`, `remote_start_drive`, `window_control`, `erase_user_data`, `trigger_homelink`, `set_pin_to_drive`, `reset_pin_to_drive_pin`, `clear_pin_to_drive_admin`, `set_valet_mode`, `reset_valet_pin`, `speed_limit_activate`, `speed_limit_deactivate`, `speed_limit_set_limit`, `speed_limit_clear_pin`, `charge_port_door_open`, `sun_roof_control` with `state: "vent"`, and `set_sentry_mode` with `on: false`. |
| `TESLA_READ_ONLY=1` | Hard-blocks every write. This is a global ceiling no client token can bypass. |
| `TESLA_BLOCKED_COMMANDS` | Comma-separated MCP tool names. Names are trimmed and lowercased. A listed command is rejected with `command_blocked` even when `TESLA_READ_ONLY=0`, `TESLA_ALLOW_SENSITIVE_COMMANDS=1`, and `confirm: true`. An empty entry in the list refuses startup. |
| per-token `read_only: true` | Further restricts that client even when the server is writable. |
| per-token `allow_sensitive_commands` | Can only restrict. `false` blocks sensitive commands for that client. `true` does not enable sensitive commands unless `TESLA_ALLOW_SENSITIVE_COMMANDS=1`. |
| per-token `blocked_commands` | String array of MCP tool names. Unioned with `TESLA_BLOCKED_COMMANDS`. A client can add restrictions and cannot remove a global block. Invalid values refuse startup. |
| per-token `allow_energy` | Required for a client with `allowed_vehicles` to use energy-site tools. Without it, `energy_products` and every `energy_*` tool is denied. Clients without `allowed_vehicles` keep energy access. |
| `MCP_SESSION_IDLE_TTL_MS` / `MCP_SESSION_MAX` | Streamable HTTP session idle lifetime and cap. At the cap the server evicts only that client's idle sessions, or returns 503. It never evicts another client's live session. |
| `TESLA_HTTP_TIMEOUT_MS` | Timeout for outgoing Tesla, OAuth, proxy, poller, and webhook requests, including reading the response body. Defaults to 15000. Compose passes this through. A timed-out refresh releases the refresh lock and leaves the token file unchanged. |
| `TESLA_POLLER` | Optional cached-data poller. Off unless set to `1`. Never calls `wake_up`. |

`tesla_status` reports configuration health, region, proxy reachability, token expiry, and `blocked_commands`. It never prints secrets or tokens. A restricted client sees only the count of snapshots for vehicles it is allowed to see.

`prepare_for_departure` and `secure_vehicle` call `assertSafeToExecute` for the workflow name and for every planned underlying command (`wake_up`, `navigation_request`, `door_lock`, `window_control`, and the rest) using the calling client's effective safety and denylist. If any step is denied, zero commands run. `dry_run: true` returns the plan and verdict without waking the car. Atomic means that pre-flight only: a later step can still fail at the car after earlier steps ran. The workflow stops on the first failure, reports which steps ran, and never auto-retries commands.

Ask the operator before setting `confirm: true`. Do not unlock, open a trunk, start driving, vent windows, disable Sentry Mode, or erase user data unless that action was explicitly requested.
