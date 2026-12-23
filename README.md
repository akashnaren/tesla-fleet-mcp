# Tesla Fleet MCP

A Tesla Fleet API Agent Plugin and MCP server that reads vehicle data and sends signed commands through official `tesla-http-proxy`.

## How it works

The server speaks MCP over stdio or Streamable HTTP. Reads go to the regional Tesla Fleet API. Commands that need Vehicle Command Protocol signing go to `tesla-http-proxy` at `TESLA_PROXY_URL`. If a signed command is required and the proxy is missing, the tool returns `proxy_required`.

Cached reads use Tesla's last-reported `vehicle_data_cached` payload and never wake the car. Live `vehicle_data` runs only while the car is online, never wakes it, and is capped per UTC day. Location is available only through `get_vehicle_location`. Details are in [docs/snapshots.md](docs/snapshots.md).

| Read | Source | Wakes the car | Billed by Tesla |
| --- | --- | --- | --- |
| `get_vehicle_data_cached`, `get_vehicle_snapshot` | Last cached subset | No | No |
| `get_vehicle_data` | Live `vehicle_data` while online | No | Yes |
| `get_vehicle_location` | Live `vehicle_data` with `location_data` | No | Yes |

| Tier | Tools | Gate |
| --- | --- | --- |
| `read` | Vehicle, account, charging, energy, status, and zero-wake workflow reads (`fleet_summary`, `check_trip_readiness`, `check_overnight_readiness`, `estimate_charge_time`, `get_api_budget_report`) | No confirmation |
| `command` | Ordinary writes such as climate, charging, navigation, `prepare_for_departure`, and `secure_vehicle` | `confirm: true` |
| `sensitive` | High-impact writes such as `door_unlock`, `actuate_trunk`, and `remote_start_drive` | `TESLA_ALLOW_SENSITIVE_COMMANDS=1` and `confirm: true` |

Workflow reads never wake the car. Compound writes pre-flight every underlying command with the same gates as the individual tools, then stop on the first car-side failure. Pre-flight is atomic; execution is not.

`TESLA_READ_ONLY=1` hard-blocks every write. `TESLA_BLOCKED_COMMANDS` is a comma-separated list of MCP tool names that stay blocked even when sensitive commands and `confirm: true` are allowed. Per-client `blocked_commands` on `MCP_AUTH_TOKENS` entries is unioned with that global list. See [docs/safety.md](docs/safety.md).

## Quick start

Node 22 or newer is required. Copy `.env.example` to `.env` and fill in secrets. Never commit tokens, client secrets, or private keys.

A Tesla developer application, hosted public key, partner registration, and virtual-key pairing are required before commands work. Pairing and proxy setup are in [docs/oauth.md](docs/oauth.md) and [docs/proxy.md](docs/proxy.md).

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
docker compose up --build -d
```

Set `MCP_TRANSPORT=http`. Authenticate `/mcp` with a bearer token of at least 16 characters. Share one server with several people by setting `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE`. `MCP_AUTH_TOKEN` remains the single-client fallback. `tesla-fleet-mcp client add|list|revoke` writes the tokens file.

```bash
MCP_AUTH_TOKENS=[{"id":"family-phone","token":"replace-with-16plus-chars","read_only":true},{"id":"owner-laptop","token":"replace-with-another-16plus","allow_sensitive_commands":false}]
```

## Repository layout

| Path | Contents |
| --- | --- |
| [`src/`](src/) | MCP server, Fleet API client, OAuth helper, safety gates, and transports |
| [`scripts/`](scripts/) | Stdio launcher, plugin validation, and plugin packaging |
| [`docs/`](docs/) | [OAuth](docs/oauth.md), [proxy](docs/proxy.md), [safety](docs/safety.md), [snapshots](docs/snapshots.md), and [self-hosting](docs/self-host.md) |
| [`docker-compose.yml`](docker-compose.yml) | MCP, `tesla-http-proxy`, and key-setup services |
| [`Dockerfile`](Dockerfile) | Streamable HTTP image used by Compose, Fly.io, and Railway |
| [`fly.toml`](fly.toml) | Fly.io volume and HTTP service config |
| [`SECURITY.md`](SECURITY.md) | Token hygiene, confirmation gates, and vulnerability reporting |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes |

Run `npm test` to run the test suite.
