# Tesla Fleet MCP

Portable Tesla Fleet API Agent Plugin: MCP server, skill, OAuth helper, and signed vehicle commands through official `tesla-http-proxy`.

## What you get

- Agent Plugin files: `plugin.json`, `mcp.json`, `skills/tesla-fleet/SKILL.md`
- Env secret names are declared in `plugin.json` under `extensions["org.agent-plugins.env"].variables` because the Agent Plugins 1.0.0 manifest schema is closed and does not allow a top-level `variables` field.
- MCP tools for vehicles, commands, user, charging, energy, partner, and `tesla_status`
- Transports: `MCP_TRANSPORT=stdio` (default) and `MCP_TRANSPORT=http` (Streamable HTTP on `PORT`, default 3000)
- Safety gates: confirmations, sensitive-command allowlist, and read-only mode
- Primary self-hosting path: Raspberry Pi + Docker Compose + Tailscale Funnel or Cloudflare Tunnel

## Prerequisites

1. A Tesla developer application with Fleet API access.
2. Host the app public key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.
3. Register the partner account in each region you use.
4. Pair the virtual key: `https://www.tesla.com/_ak/<domain>`.
5. Run [tesla-http-proxy](https://github.com/teslamotors/vehicle-command) for Vehicle Command Protocol signing.
6. Node 20 or newer for the local stdio plugin. Docker images and CI use Node 22 LTS.

Copy `.env.example` to `.env` and fill in secrets. Never commit tokens, client secrets, or private keys.

## OAuth helper CLI

```bash
npm install
npm run build

# Print the Tesla authorize URL
npx tesla-fleet-mcp auth url --redirect-uri https://localhost/callback

# Exchange the callback code; persist rotation to TESLA_TOKENS_FILE
npx tesla-fleet-mcp auth exchange --code "$CODE" --redirect-uri https://localhost/callback

# Refresh and rotate tokens
npx tesla-fleet-mcp auth refresh

# Print the virtual-key pairing URL
npx tesla-fleet-mcp auth pair --domain example.com
```

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts. Keep one running instance per token file so two processes cannot rotate the same refresh token.

## Local Cursor / stdio

Build once, then point Cursor at the plugin root or this MCP config:

```json
{
  "mcpServers": {
    "tesla-fleet": {
      "command": "node",
      "args": ["/absolute/path/to/tesla-fleet-mcp/dist/cli.js"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "TESLA_CLIENT_ID": "...",
        "TESLA_CLIENT_SECRET": "...",
        "TESLA_TOKENS_FILE": "/absolute/path/to/tokens.json",
        "TESLA_REGION": "na",
        "TESLA_PROXY_URL": "https://localhost:4443"
      }
    }
  }
}
```

`mcp.json` uses `${PLUGIN_ROOT}` and `${VAR}` placeholders for Agent Plugin hosts.

## Vehicle commands and the proxy

Reads go to the regional Fleet API. Commands go to `TESLA_PROXY_URL` when it is set. If a command requires signing and the proxy is missing, the tool returns a clear `proxy_required` error.

Start the official proxy:

```bash
tesla-http-proxy -tls-key tls-key.pem -cert tls-cert.pem -key-file fleet-key.pem -port 4443
```

Generate `tls-cert.pem` with subject alternative names that match every hostname clients will use, including Docker Compose service DNS:

```bash
mkdir -p config
openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout config/tls-key.pem -out config/tls-cert.pem -days 365 \
  -subj "/CN=tesla-http-proxy" \
  -addext "subjectAltName=DNS:localhost,DNS:tesla-http-proxy,IP:127.0.0.1"
```

If the proxy uses a private CA, set `TESLA_PROXY_CA` to the cert file. `mcp.json` passes `TESLA_PROXY_CA` and `TESLA_PROXY_INSECURE` through to the stdio server. Prefer the CA file over `TESLA_PROXY_INSECURE=1`.

## Safety

| Setting | Effect |
| --- | --- |
| default | Reads are free. Commands need `confirm: true`. |
| `TESLA_ALLOW_SENSITIVE_COMMANDS=1` | Allows high-impact commands when `confirm: true`: `door_unlock`, `actuate_trunk`, `remote_start_drive`, `window_control`, `erase_user_data`, `trigger_homelink`, `set_pin_to_drive`, `reset_pin_to_drive_pin`, `clear_pin_to_drive_admin`, `set_valet_mode`, `reset_valet_pin`, `speed_limit_activate`, `speed_limit_deactivate`, `speed_limit_set_limit`, `speed_limit_clear_pin`, `charge_port_door_open`, `sun_roof_control` with `state: "vent"`, and `set_sentry_mode` with `on: false`. |
| `TESLA_READ_ONLY=1` | Hard-blocks every write. This is a global ceiling no client token can bypass. |
| per-token `read_only: true` | Further restricts that client even when the server is writable. |
| per-token `allow_sensitive_commands` | When set, governs that client's sensitive commands. `false` tightens access; `true` allows sensitive commands for that client even if the global flag is off. |
| per-token `allow_energy` | Required for a client with `allowed_vehicles` to use energy-site tools. Without it, `energy_products` and every `energy_*` tool is denied. Clients without `allowed_vehicles` keep energy access. |
| `MCP_SESSION_IDLE_TTL_MS` / `MCP_SESSION_MAX` | Streamable HTTP session idle lifetime and cap. At the cap the server evicts only that client's idle sessions, or returns 503. It never evicts another client's live session. |
| `TESLA_HTTP_TIMEOUT_MS` | Timeout for outgoing Tesla and OAuth requests. Defaults to 15000. A timed-out refresh releases the refresh lock and leaves the token file unchanged. |

## Token file persistence

Rotated refresh tokens are written to `TESLA_TOKENS_FILE`. The server keeps one in-process refresh lock and writes the token file atomically (`0600`, `fsync`, rename). Mount a durable volume at that path and run **one instance per token file**. Two processes sharing one refresh token will invalidate each other after the first rotation. Multiple MCP clients can share the one running server.

## Raspberry Pi + Docker Compose

This is the primary self-hosting path. The official `tesla/vehicle-command` image publishes `linux/arm64` and `linux/amd64`. Compose keeps MCP on loopback so Tailscale Funnel or Cloudflare Tunnel can publish one public HTTPS URL. External clients only need that URL and their bearer token.

1. Install Docker on the Pi (ARM64) and clone this repo.
2. Generate proxy TLS material with SANs for `tesla-http-proxy`:

```bash
mkdir -p config
openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout config/tls-key.pem -out config/tls-cert.pem -days 365 \
  -subj "/CN=tesla-http-proxy" \
  -addext "subjectAltName=DNS:localhost,DNS:tesla-http-proxy,IP:127.0.0.1"
# also place the Fleet command private key at config/fleet-key.pem
```

3. Create per-client tokens of at least 16 characters and optional default vehicles:

```bash
openssl rand -hex 24
```

```bash
# .env
TESLA_CLIENT_ID=...
TESLA_CLIENT_SECRET=...
TESLA_REFRESH_TOKEN=...
MCP_AUTH_TOKENS=[{"id":"family-phone","token":"replace-with-16plus-chars","default_vehicle":"5YJ3E1EA0MF000001","allowed_vehicles":["5YJ3E1EA0MF000001"],"read_only":true},{"id":"owner-laptop","token":"replace-with-another-16plus","allow_sensitive_commands":true}]
MCP_ALLOWED_ORIGINS=mcp.example.com
MCP_TRUST_PROXY=1
```

`MCP_AUTH_TOKEN` still works as a single-client fallback. Prefer `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE` when more than one person connects. `allowed_vehicles` must be a non-empty array of VINs or display names; a missing, empty, or misspelled profile key refuses startup. A restricted token cannot use energy-site tools unless that profile also sets `allow_energy: true`. Compose passes `MCP_SESSION_IDLE_TTL_MS` and `MCP_SESSION_MAX` through to the container. SIGTERM and SIGINT close the HTTP server, wait for an in-flight token refresh, and flush the token file. To load profiles from a file, put JSON at `config/mcp-auth-tokens.json` and set `MCP_AUTH_TOKENS_FILE=/config/mcp-auth-tokens.json`. Compose already mounts `./config` read-only; the entrypoint copies the file into `/data` if the `node` user cannot read the mount.

4. Start the stack:

```bash
docker compose up --build -d
```

Compose stores rotated Tesla tokens in the named volume `tesla-data` at `/data/tokens.json` and reads proxy certs from `./config`. MCP listens on `127.0.0.1:3000`. The container entrypoint fixes `/data` ownership so named volumes and bind mounts work with `USER node`.

5. Publish HTTPS without requiring Tailscale on family devices.

Tailscale Funnel:

```bash
tailscale funnel 3000
```

Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

Point `MCP_ALLOWED_ORIGINS` at the public hostname, for example `mcp.example.com`. Set `MCP_TRUST_PROXY=1` so rate limiting can use `CF-Connecting-IP`, `Fly-Client-IP`, or `X-Forwarded-For`. Leave it unset to use the socket address.

6. Connect an external MCP client with only the public URL and bearer token:

```json
{
  "mcpServers": {
    "tesla-fleet": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-16plus-chars"
      }
    }
  }
}
```

If a tool call omits `vehicle`, that client's `default_vehicle` is used, then `TESLA_DEFAULT_VEHICLE`.

## Docker

The same Compose file works on amd64 hosts. Place proxy certs and the fleet private key in `./config`, then `docker compose up --build`. Health is at `/healthz`. Send `Authorization: Bearer <token>`. Tokens must be at least 16 characters.

## Fly.io

Use `fly.toml` as a starting point. Store Tesla credentials and MCP bearer tokens as Fly secrets. Create the volume before the first deploy:

```bash
fly volumes create tesla_data --size 1
```

`fly.toml` mounts that volume at `/data`, sets `TESLA_TOKENS_FILE=/data/tokens.json`, and enables `MCP_TRUST_PROXY=1`. Scale to one machine attached to the volume. Set `MCP_ALLOWED_ORIGINS` to the app hostname, for example `tesla-fleet-mcp.fly.dev`. Run `tesla-http-proxy` as a separate private app and set `TESLA_PROXY_URL` to that internal URL.

## Railway

1. Create a service from this repo. Railway uses the Dockerfile.
2. Set `MCP_TRANSPORT=http`, `PORT`, MCP bearer tokens (at least 16 characters), `MCP_ALLOWED_ORIGINS`, `MCP_TRUST_PROXY=1`, and the `TESLA_*` variables.
3. Attach a volume at `/data` and set `TESLA_TOKENS_FILE=/data/tokens.json`. Keep one replica per token file.
4. Add a second service from `tesla/vehicle-command` with the proxy key material, and point `TESLA_PROXY_URL` at it.

## Regions

- `na`: `https://fleet-api.prd.na.vn.cloud.tesla.com`
- `eu`: `https://fleet-api.prd.eu.vn.cloud.tesla.com`
- `cn`: `https://fleet-api.prd.cn.vn.cloud.tesla.cn`

Token refresh uses `https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token`.

## Development

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run validate:plugin
```

`tesla_status` reports configuration health, region, proxy reachability, and token expiry. It never prints secrets or tokens.
