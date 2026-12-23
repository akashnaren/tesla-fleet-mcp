# Tesla Fleet MCP

Portable Tesla Fleet API Agent Plugin: MCP server, skill, OAuth helper, and signed vehicle commands through official `tesla-http-proxy`.

## What you get

- Agent Plugin files: `plugin.json`, `mcp.json`, `skills/tesla-fleet/SKILL.md`
- Env secret names are declared in `plugin.json` under `extensions["org.agent-plugins.env"].variables` because the Agent Plugins 1.0.0 manifest schema is closed and does not allow a top-level `variables` field.
- MCP tools for vehicles, commands, user, charging, energy, partner, cached snapshots, and `tesla_status`
- Transports: `MCP_TRANSPORT=stdio` (default) and `MCP_TRANSPORT=http` (Streamable HTTP on `PORT`, default 3000)
- Safety gates: confirmations, sensitive-command allowlist, and read-only mode
- Primary self-hosting path: Raspberry Pi + Docker Compose + Tailscale Funnel or Cloudflare Tunnel

## Prerequisites

1. A Tesla developer application with Fleet API access.
2. Host the app public key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.
3. Register the partner account in each region you use.
4. Pair the virtual key: `https://www.tesla.com/_ak/<domain>`.
5. Run [tesla-http-proxy](https://github.com/teslamotors/vehicle-command) for Vehicle Command Protocol signing.
6. Node 22 or newer. Docker images and CI use Node 22 LTS.

Copy `.env.example` to `.env` and fill in secrets. Never commit tokens, client secrets, or private keys.

## OAuth helper CLI

```bash
npm ci

# Print the Tesla authorize URL
npx tesla-fleet-mcp auth url --redirect-uri http://localhost:8765/callback

# Exchange the callback code. Writes TESLA_TOKENS_FILE and does not print the refresh token.
npx tesla-fleet-mcp auth exchange --code "$CODE" --redirect-uri http://localhost:8765/callback

# Refresh and rotate tokens
npx tesla-fleet-mcp auth refresh

# Print the virtual-key pairing URL
npx tesla-fleet-mcp auth pair --domain example.com
```

`--redirect-uri` must exactly match a redirect URI registered on the Tesla developer application. Tesla rejects an unregistered value with `The 'redirect_uri' supplied is not registered for this 'client_id'.` The CLI default and the examples above use the loopback URI `http://localhost:8765/callback`. Register that exact URI on the Tesla app before using the default, or pass the callback URI you registered.

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts. Keep one running instance per token file so two processes cannot rotate the same refresh token. `auth exchange` writes that file and does not print the refresh token. If the file already exists, exchange refuses to overwrite it unless you pass `--replace` for a deliberate new login.

## Local Cursor / stdio

From a fresh checkout, install once so dependencies and `dist/` are present:

```bash
npm ci
```

`npm ci` runs the `prepare` script and builds `dist/cli.js`. Point Cursor at the plugin root or this MCP config:

```json
{
  "mcpServers": {
    "tesla-fleet": {
      "command": "node",
      "args": ["/absolute/path/to/tesla-fleet-mcp/scripts/start-stdio.mjs"],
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

`mcp.json` starts `${PLUGIN_ROOT}/scripts/start-stdio.mjs`. If `dist/cli.js` is missing and `node_modules` is present, the launcher rebuilds before serving stdio. If `node_modules` is missing, it exits with instructions to run `npm ci`. `${PLUGIN_ROOT}` and `${VAR}` placeholders are for Agent Plugin hosts.

A self-contained plugin bundle with prebuilt `dist/` and production dependencies is produced by `npm run pack:plugin`. The archive is written under `artifacts/` and is not a public release.

## Vehicle commands and the proxy

Reads go to the regional Fleet API. Commands go to `TESLA_PROXY_URL` when it is set. If a command requires signing and the proxy is missing, the tool returns a clear `proxy_required` error.

Start the official proxy:

```bash
tesla-http-proxy -tls-key tls-key.pem -cert tls-cert.pem -key-file fleet-key.pem -port 4443
```

Generate `tls-cert.pem` with subject alternative names that match every hostname clients will use, including Docker Compose service DNS:

```bash
mkdir -p config
if [ -e config/tls-key.pem ] || [ -e config/tls-cert.pem ]; then
  echo "TLS files already exist; refusing to overwrite" >&2
else
  ( umask 077
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout config/tls-key.pem -out config/tls-cert.pem -days 365 \
      -subj "/CN=tesla-http-proxy" \
      -addext "subjectAltName=DNS:localhost,DNS:tesla-http-proxy,IP:127.0.0.1"
  )
  chmod 644 config/tls-cert.pem
fi

# Copy the Fleet command private key that matches the public key already hosted for Tesla.
# Replace the source path with your existing key. Do not generate a new key if that public key is already registered.
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
else
  ( umask 077
    install -m 600 /path/to/existing/fleet-private-key.pem config/fleet-key.pem
  )
fi
```

Keep the TLS private key and Fleet command private key mode `0600` from creation, including when copying. Compose copies those keys into the `proxy-config` volume, sets them owned by the proxy image user, and leaves them mode `0600`. MCP mounts only the public proxy certificate.

Generate a Fleet command private key only if you do not already have one:

```bash
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
  exit 1
fi
( umask 077
  openssl ecparam -name prime256v1 -genkey -noout -out config/fleet-key.pem
)
openssl ec -in config/fleet-key.pem -pubout -out config/fleet-public-key.pem
```

A newly generated key will not match a public key already hosted for Tesla. Host `config/fleet-public-key.pem` at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem` on the domain registered with Tesla, then complete partner registration, before commands will work. Never host the private key.

If the proxy uses a private CA, set `TESLA_PROXY_CA` to the cert file. `mcp.json` passes `TESLA_PROXY_CA` and `TESLA_PROXY_INSECURE` through to the stdio server. Prefer the CA file over `TESLA_PROXY_INSECURE=1`.

## Safety

| Setting | Effect |
| --- | --- |
| default | Reads need no confirmation. Commands need `confirm: true`. |
| `TESLA_ALLOW_SENSITIVE_COMMANDS=1` | Allows high-impact commands when `confirm: true`: `door_unlock`, `actuate_trunk`, `remote_start_drive`, `window_control`, `erase_user_data`, `trigger_homelink`, `set_pin_to_drive`, `reset_pin_to_drive_pin`, `clear_pin_to_drive_admin`, `set_valet_mode`, `reset_valet_pin`, `speed_limit_activate`, `speed_limit_deactivate`, `speed_limit_set_limit`, `speed_limit_clear_pin`, `charge_port_door_open`, `sun_roof_control` with `state: "vent"`, and `set_sentry_mode` with `on: false`. |
| `TESLA_READ_ONLY=1` | Hard-blocks every write. This is a global ceiling no client token can bypass. |
| per-token `read_only: true` | Further restricts that client even when the server is writable. |
| per-token `allow_sensitive_commands` | When set, governs that client's sensitive commands. `false` tightens access; `true` allows sensitive commands for that client even if the global flag is off. |
| per-token `allow_energy` | Required for a client with `allowed_vehicles` to use energy-site tools. Without it, `energy_products` and every `energy_*` tool is denied. Clients without `allowed_vehicles` keep energy access. |
| `MCP_SESSION_IDLE_TTL_MS` / `MCP_SESSION_MAX` | Streamable HTTP session idle lifetime and cap. At the cap the server evicts only that client's idle sessions, or returns 503. It never evicts another client's live session. |
| `TESLA_HTTP_TIMEOUT_MS` | Timeout for outgoing Tesla, OAuth, proxy, poller, and webhook requests, including reading the response body. Defaults to 15000. Compose passes this through. A timed-out refresh releases the refresh lock and leaves the token file unchanged. |
| `TESLA_POLLER` | Optional cached-data poller. Off unless set to `1`. Never calls `wake_up`. |

## Cached snapshots and the optional poller

`GET /api/1/vehicles` and `GET /api/1/vehicles/{vin}/vehicle_data_cached` have no Tesla pricing category and are not charged. Live `vehicle_data`, commands, and wakes are billed. The local usage meter counts only those billed calls, per UTC day and month, and persists them in `TESLA_USAGE_FILE` (or `usage.json` beside `TESLA_TOKENS_FILE`). `get_api_usage` reports the counts. List and cached reads are omitted from that budget.

`get_vehicle_data_cached` reads Tesla's last-reported subset of `charge_state`, `climate_state`, `gui_settings`, and `vehicle_state`. It works while the car is asleep or offline and never wakes the car. Each block timestamp is returned so callers can see data age. HTTP 404 means no cache is stored. HTTP 412 means the vehicle does not support cached data. Location, `drive_state`, and media are not in the cached payload.

The poller stays off by default. When `TESLA_POLLER=1`, it runs inside the MCP process, reuses the existing Tesla client and token store, and never writes the token file itself. Each tick makes one `GET /api/1/vehicles` plus one `vehicle_data_cached` call per vehicle. It never calls `wake_up` and never issues live `vehicle_data`. Default cadence is every 15 minutes from 07:00 to 20:00 America/Los_Angeles and every 60 minutes from 20:00 to 07:00 if the host is up. Override with `TESLA_POLLER_DAY_INTERVAL_MS` and `TESLA_POLLER_NIGHT_INTERVAL_MS`. HTTP 429 backs off using `Retry-After`. Other 4xx responses are not loop-retried. SIGTERM and SIGINT stop the poller before the token file is flushed.

Snapshots are served through MCP, so per-client `allowed_vehicles` still applies. Each snapshot includes `fetched_at`, block timestamps, data age, and a `stale` flag when the snapshot is older than twice the current cadence. `get_vehicle_snapshot` reads the in-process store and does not call Tesla.

On-demand live `vehicle_data` runs only while the car is online and never wakes it. `TESLA_LIVE_READ_DAILY_CAP` defaults to 20 live reads per UTC day across all vehicles and survives restarts. Simultaneous live reads reserve a slot before the Tesla call, so they cannot exceed the cap. After the cap, or when the car is asleep, `get_vehicle_data` returns the cached snapshot. `get_vehicle_data` rejects `location_data`, `drive_state`, and other location endpoint spellings, and it strips location fields from default or full live reads. Location comes only from `get_vehicle_location`, which issues live `vehicle_data` with `location_data` while the car is online. That live location read shows a location-sharing icon on the car and counts toward the daily cap.

`TESLA_SNAPSHOT_WEBHOOK_URL` is optional and operator-only. The webhook bypasses per-client allowlists and sends every vehicle's VIN and display name, plus snapshot age and charge/lock fields. It never includes tokens. Set `TESLA_SNAPSHOT_WEBHOOK_VEHICLES` to a comma-separated list of VINs or display names to limit which cars are included. An empty entry or otherwise invalid filter refuses startup. It posts only when a matching snapshot changes. The URL must be https, must not include credentials, and must not resolve to loopback, private, or IPv4-mapped private addresses. The DNS lookup used for that check is pinned to the address the webhook actually connects to, TLS still verifies the original hostname, redirects are not followed, and the request times out with `TESLA_HTTP_TIMEOUT_MS`.

Fleet Telemetry can later replace the poller as the snapshot source. This release does not implement telemetry streaming.

## Token file persistence

Rotated refresh tokens are written to `TESLA_TOKENS_FILE`. The server keeps one in-process refresh lock and writes the token file atomically (`0600`, `fsync`, rename). Mount a durable volume at that path and run **one instance per token file**. Two processes sharing one refresh token will invalidate each other after the first rotation. Multiple MCP clients can share the one running server.

Imported token files may contain Tesla's original `expires_in` and `obtained_at` fields instead of `expires_at`. Load uses `expires_at` when present. Otherwise it computes expiry from `obtained_at` plus `expires_in`. `obtained_at` may be Unix seconds, Unix milliseconds, or an ISO-8601 timestamp. If those fields are missing and the access token is a JWT, the JWT `exp` claim is used. If expiry cannot be determined, the access token is treated as expired and the existing refresh path runs.

## Raspberry Pi + Docker Compose

This is the primary self-hosting path. The official `tesla/vehicle-command` image publishes `linux/arm64` and `linux/amd64`. Compose keeps MCP on loopback so Tailscale Funnel or Cloudflare Tunnel can publish one public HTTPS URL. External clients only need that URL and their bearer token.

1. Install Docker on the Pi (ARM64). While this repository is private, cloning requires GitHub access to `akashnaren/tesla-fleet-mcp`. Sign in with a GitHub account that can read the repo, then clone it:

```bash
git clone https://github.com/akashnaren/tesla-fleet-mcp.git
cd tesla-fleet-mcp
```

2. Create proxy TLS material with SANs for `tesla-http-proxy`, and install the Fleet command private key. Re-running these commands refuses to overwrite existing files:

```bash
mkdir -p config
if [ -e config/tls-key.pem ] || [ -e config/tls-cert.pem ]; then
  echo "TLS files already exist; refusing to overwrite" >&2
else
  ( umask 077
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout config/tls-key.pem -out config/tls-cert.pem -days 365 \
      -subj "/CN=tesla-http-proxy" \
      -addext "subjectAltName=DNS:localhost,DNS:tesla-http-proxy,IP:127.0.0.1"
  )
  chmod 644 config/tls-cert.pem
fi

# Copy the existing Fleet command private key that matches the public key hosted for Tesla.
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
else
  ( umask 077
    install -m 600 /path/to/existing/fleet-private-key.pem config/fleet-key.pem
  )
fi
```

Leave the private keys mode `0600` from creation, including when copying. On `docker compose up`, the `proxy-keys` service copies them into the `proxy-config` volume as mode `0600` owned by the proxy container user. The host user does not need to match that UID. MCP mounts only `config/tls-cert.pem`.

If you have no Fleet command private key yet, generate one only when `config/fleet-key.pem` is absent:

```bash
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
  exit 1
fi
( umask 077
  openssl ecparam -name prime256v1 -genkey -noout -out config/fleet-key.pem
)
openssl ec -in config/fleet-key.pem -pubout -out config/fleet-public-key.pem
```

A new key will not match a public key already hosted for Tesla. Publish the derived public key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem` on the domain registered with Tesla before commands work. Never host `config/fleet-key.pem`.

3. Create `.env` from the example file. Fill in `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET`, and MCP bearer tokens. Leave `TESLA_REFRESH_TOKEN` empty. Compose reads the refresh token from the `/data/tokens.json` volume, so nothing is pasted or echoed:

```bash
cp .env.example .env
```

Build the MCP image, then run the OAuth helper inside that image so the token file is written directly into the Compose volume:

```bash
docker compose build mcp
docker compose run --rm --no-deps mcp node dist/cli.js auth url --redirect-uri http://localhost:8765/callback
```

Open the printed URL, then exchange the callback code. `auth exchange` writes `/data/tokens.json` in the `tesla-data` volume and does not print the refresh token:

```bash
docker compose run --rm --no-deps mcp node dist/cli.js auth exchange --code "$CODE" --redirect-uri http://localhost:8765/callback
```

If you already have a `tokens.json` from an earlier login, import that file instead of exchanging again. Create it mode `0600`, then copy it into the volume only when the volume has no token file:

```bash
( umask 077; install -m 600 /path/to/existing/tokens.json ./tokens.json )
docker compose run --rm --no-deps --user 0:0 --entrypoint /bin/sh \
  -v "$PWD/tokens.json:/import/tokens.json:ro" \
  mcp /usr/local/bin/docker-import-tokens.sh
```

The import helper refuses to overwrite an existing `/data/tokens.json`, so a newer rotated token already in the volume is kept. The container entrypoint then makes `/data/tokens.json` owned by `node` and mode `0600` so the server can read it and rewrite it during rotation. Run only one Compose stack per token file. Do not `cat` the token file, and do not put the refresh token in shell history.

If you must keep a refresh token in `.env` instead, write it without printing:

```bash
python3 - <<'PY'
from pathlib import Path
token = Path("tokens.json").read_text()
# Prefer the volume import above. This fallback copies the refresh token into .env without echoing it.
import json
refresh = json.loads(token)["refresh_token"]
path = Path(".env")
text = path.read_text()
lines = []
replaced = False
for line in text.splitlines():
    if line.startswith("TESLA_REFRESH_TOKEN="):
        lines.append("TESLA_REFRESH_TOKEN=" + refresh)
        replaced = True
    else:
        lines.append(line)
if not replaced:
    lines.append("TESLA_REFRESH_TOKEN=" + refresh)
path.write_text("\n".join(lines) + "\n")
PY
chmod 600 .env
```

That fallback still leaves a copy of the secret in `.env`. Prefer the volume token file. Refresh tokens are single-use.

4. Create per-client tokens of at least 16 characters and optional default vehicles:

```bash
openssl rand -hex 24
```

```bash
# .env
TESLA_CLIENT_ID=...
TESLA_CLIENT_SECRET=...
TESLA_REFRESH_TOKEN=
MCP_AUTH_TOKENS=[{"id":"family-phone","token":"replace-with-16plus-chars","default_vehicle":"YOUR_VIN","allowed_vehicles":["YOUR_VIN"],"read_only":true},{"id":"owner-laptop","token":"replace-with-another-16plus","allow_sensitive_commands":true}]
MCP_ALLOWED_ORIGINS=localhost,127.0.0.1
MCP_TRUST_PROXY=1
```

`MCP_AUTH_TOKEN` still works as a single-client fallback. Prefer `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE` when more than one person connects. `allowed_vehicles` must be a non-empty array of VINs or display names; a missing, empty, or misspelled profile key refuses startup. A restricted token cannot use energy-site tools unless that profile also sets `allow_energy: true`. Compose passes `MCP_SESSION_IDLE_TTL_MS` and `MCP_SESSION_MAX` through to the container. SIGTERM and SIGINT close the HTTP server, wait for an in-flight token refresh, and flush the token file. To load profiles from a file, put JSON at `config/mcp-auth-tokens.json`, add a read-only bind mount of that file to `/config/mcp-auth-tokens.json`, and set `MCP_AUTH_TOKENS_FILE=/config/mcp-auth-tokens.json`. The entrypoint copies the file into `/data` if the `node` user cannot read the mount.

5. Start the stack:

```bash
docker compose up --build -d
```

Compose stores rotated Tesla tokens in the named volume `tesla-data` at `/data/tokens.json`, billed-call counts at `/data/usage.json`, and proxy key material in the named volume `proxy-config`. The poller stays off unless `TESLA_POLLER=1`. MCP listens on `127.0.0.1:3000`. The container entrypoint fixes `/data` ownership and sets `/data/tokens.json` to mode `0600` so the `node` user can read and rotate it. Keep one running stack per token file.

6. Publish HTTPS without requiring Tailscale on family devices.

Tailscale Funnel:

Install Tailscale on the Pi, then sign in:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

`sudo tailscale up` prints a URL. Open it and authenticate the device to your tailnet. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), open DNS, enable MagicDNS if needed, and under HTTPS Certificates select Enable HTTPS. Funnel also needs the `funnel` node attribute; running `tailscale funnel` can add it after you approve the prompt. Then publish local port 3000:

```bash
sudo tailscale funnel --bg 3000
sudo tailscale funnel status
```

Funnel prints a public URL such as `https://<machine-name>.<tailnet>.ts.net`. That `*.ts.net` hostname is the public hostname. Funnel listens on ports 443, 8443, and 10000 and proxies to local port 3000.

Cloudflare Tunnel, named tunnel with a stable hostname:

Install `cloudflared` on Raspberry Pi OS / Debian:

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install cloudflared
```

The domain must already be on Cloudflare. Then create a named tunnel:

```bash
cloudflared tunnel login
cloudflared tunnel create tesla-fleet-mcp
```

Write `~/.cloudflared/config.yml` with the tunnel UUID and credentials path from the create output:

```yaml
tunnel: <Tunnel-UUID>
credentials-file: /home/<user>/.cloudflared/<Tunnel-UUID>.json

ingress:
  - hostname: mcp.example.com
    service: http://127.0.0.1:3000
  - service: http_status:404
```

Route DNS and run the tunnel:

```bash
cloudflared tunnel route dns tesla-fleet-mcp mcp.example.com
cloudflared tunnel run tesla-fleet-mcp
```

A Quick Tunnel is only for a short test:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

That command prints a temporary `*.trycloudflare.com` URL. The hostname changes every time the Quick Tunnel restarts. Use a named tunnel for a stable hostname.

After you know the real public hostname, set `MCP_ALLOWED_ORIGINS` in `.env` to that hostname, for example `device.tailnet.ts.net` or `mcp.example.com`. Set `MCP_TRUST_PROXY=1` so rate limiting can use `CF-Connecting-IP`, `Fly-Client-IP`, or `X-Forwarded-For`. Leave it unset to use the socket address. Restart Compose so the container picks up the new origin:

```bash
docker compose up -d
```

7. Connect an external MCP client with only the public URL and bearer token:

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

The same Compose file works on amd64 hosts. Place the proxy certificate and mode `0600` private keys in `./config`, then `docker compose up --build`. Compose pins `tesla/vehicle-command` to `0.4.1` by digest. The MCP container health-checks `GET /healthz`. Send `Authorization: Bearer <token>`. Tokens must be at least 16 characters.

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
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run validate:plugin
npm run smoke:stdio
npm run pack:plugin
```

`tesla_status` reports configuration health, region, proxy reachability, and token expiry. It never prints secrets or tokens. A restricted client sees only the count of snapshots for vehicles it is allowed to see. `tesla-http-proxy` has no `/healthz` endpoint. When that check returns HTTP 403, `tesla_status` sets `proxy_reachable: true` and explains that the 403 confirms TLS reachability.
