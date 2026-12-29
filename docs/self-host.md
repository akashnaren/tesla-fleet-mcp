## OAuth helper

The helper CLI prints the Tesla authorize URL, exchanges a callback code, refreshes tokens, and prints the virtual-key pairing URL.

```bash
npm ci

# Print the Tesla authorize URL, including vehicle_charging_cmds
npx tesla-fleet-mcp auth url --redirect-uri http://localhost:8765/callback
node scripts/print-authorize-url.mjs --redirect-uri http://localhost:8765/callback

# Exchange the callback code. Writes TESLA_TOKENS_FILE and does not print the refresh token.
npx tesla-fleet-mcp auth exchange --code "$CODE" --redirect-uri http://localhost:8765/callback

# Refresh and rotate tokens
npx tesla-fleet-mcp auth refresh

# Print the virtual-key pairing URL
npx tesla-fleet-mcp auth pair --domain example.com
```

`--redirect-uri` must exactly match a redirect URI registered on the Tesla developer application. Tesla rejects an unregistered value with `The 'redirect_uri' supplied is not registered for this 'client_id'.` The CLI default and the examples above use the loopback URI `http://localhost:8765/callback`. Register that exact URI on the Tesla app before using the default, or pass the callback URI you registered.

The authorize URL requests `vehicle_charging_cmds` and sets `prompt_missing_scopes=true` so an existing grant can add that scope. Tesla also requires Vehicle Charging Management to be enabled on the developer application under API & Scopes; application scope changes can take up to 10 minutes. `auth url` and `scripts/print-authorize-url.mjs` print the URL, state, and requested scopes. They never print tokens or the client secret. Charging history, invoice, sessions, and `get_charging_summary` stay read-only. The same scope also covers charging location and start/stop/schedule commands, which still need `confirm: true`, and `TESLA_READ_ONLY=1` still blocks those writes.

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts. Keep one running instance per token file so two processes cannot rotate the same refresh token. `auth exchange` writes that file and does not print the refresh token. If the file already exists, exchange refuses to overwrite it unless you pass `--replace` for a deliberate new login.

## Stored odometer reset

If a cluster replacement makes the true odometer lower than the stored last-live value, replace the stored value with:

```bash
npx tesla-fleet-mcp odometer reset --reset --vehicle 5YJ3E1EA1KF000001 --miles 1200
```

`--reset` and `--vehicle` are required. `--miles` must be a plain decimal with no leading or trailing whitespace. `TESLA_READ_ONLY=1`, including `read_only` in the config file, refuses the reset. Cached and live reads never take this path. After a reset, cached readings cannot replace the stored value until the first live reading. That live reading replaces the stored value even when it is lower, but only when its Tesla timestamp is present, not more than 5 minutes in the future, and not earlier than the reset. A missing, future, or earlier timestamp keeps the hold and logs `odometer_reset_live_rejected` with no values. The first live reading is also rejected when it is `0` after a positive reset, or when it drops by more than 10% of the reset value. That rejection keeps the marker, writes an audit row with reason `live_after_reset_implausible`, and logs `odometer_reset_live_implausible` with no values. An accepted first live read writes the audit row, stored value, and marker clear in one SQLite transaction. Snapshots, including `vehicle_state.odometer`, always show the stored value. Startup rewrites the snapshot file when reconciliation changes a stored odometer. Snapshot writes take `BEGIN IMMEDIATE` on `snapshot-lock.sqlite` next to the data directory, write `snapshots.json` with temp file, `fsync`, and rename, then commit. That lock file holds no vehicle data, uses `journal_mode=DELETE`, and stays mode `0600`. The call-friction SQLite store is separate, so a snapshot write does not block odometer or call-log writes. The server sets the lock database `busy_timeout` to 0, tries `BEGIN IMMEDIATE`, and retries with jittered `setTimeout` backoff for up to 5 seconds. That wait does not block the event loop. The CLI may keep the blocking 5 second busy wait. SQLite releases that lock if the holder dies, so there is no PID lock file and no stale-lock recovery. Startup removes a leftover `snapshots.json.lock` from an older version. Snapshot files stay mode `0600`. If `odometer reset` commits the SQLite value and then times out waiting for the snapshot lock, the command prints the stored miles, prints `{"snapshot":"deferred"}`, and exits `3`. A successful snapshot write prints `{"snapshot":"written"}` and exits `0`. A server snapshot write that still cannot take the lock after 5 seconds stays pending and retries in the background until it is written or replaced by a newer snapshot for that vehicle. Tool results that write a snapshot include `snapshot: "written"`, `"deferred"`, or `"pending_retry"`. Cached snapshot reads do not wait on the write lock. They return the last committed snapshot file. On `SIGTERM` or `SIGINT`, the server waits up to 1 second for the snapshot lock. If the lock is still held, unwritten snapshots are saved immediately to `snapshots.json.pending` and replayed at the next startup, after the stored odometer overlay. A pending snapshot with the same timestamp as the on-disk snapshot does not replace it. A deferred `odometer reset` waits once for the snapshot lock, then exits. While the service is stopped, `snapshot-lock.sqlite` and `snapshots.json.pending` are safe to delete. Reset audit rows stay in the call-friction SQLite store for 90 days.

## Snapshot lock upgrade

Fully stop the old service before starting the new one. Older versions write `snapshots.json` without the SQLite `BEGIN IMMEDIATE` lock, so an overlapping old process can overwrite a locked write from the new version. After the old process has exited, start the new service. Startup deletes a leftover `snapshots.json.lock` from the old PID-lock versions.

## Token file persistence

Rotated refresh tokens are written to `TESLA_TOKENS_FILE`. The server keeps one in-process refresh lock and writes the token file atomically (`0600`, `fsync`, rename). Mount a durable volume at that path and run **one instance per token file**. Two processes sharing one refresh token will invalidate each other after the first rotation. Multiple MCP clients can share the one running server.

Imported token files may contain Tesla's original `expires_in` and `obtained_at` fields instead of `expires_at`. Load uses `expires_at` when present. Otherwise it computes expiry from `obtained_at` plus `expires_in`. `obtained_at` may be Unix seconds, Unix milliseconds, or an ISO-8601 timestamp. If those fields are missing and the access token is a JWT, the JWT `exp` claim is used. If expiry cannot be determined, the access token is treated as expired and the existing refresh path runs.

## Regions

- `na`: `https://fleet-api.prd.na.vn.cloud.tesla.com`
- `eu`: `https://fleet-api.prd.eu.vn.cloud.tesla.com`
- `cn`: `https://fleet-api.prd.cn.vn.cloud.tesla.cn`

Token refresh uses `https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token`.

## Vehicle commands and tesla-http-proxy

Reads go to the regional Fleet API. Commands go to `TESLA_PROXY_URL` when it is set. If a command requires signing and the proxy is missing, the tool returns a clear `proxy_required` error.

Start the official [tesla-http-proxy](https://github.com/teslamotors/vehicle-command):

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

`tesla-http-proxy` has no `/healthz` endpoint. When that check returns HTTP 403, `tesla_status` sets `proxy_reachable: true` and explains that the 403 confirms TLS reachability.

# Self-hosted Streamable HTTP

The primary self-hosting path is Raspberry Pi, Docker Compose, and Tailscale Funnel or Cloudflare Tunnel. The same Compose file works on amd64 hosts. Fly.io and Railway are also supported. Compose keeps MCP on loopback so a tunnel can publish one public HTTPS URL. External clients only need that URL and their bearer token.

The official `tesla/vehicle-command` image publishes `linux/arm64` and `linux/amd64`. Compose pins `tesla/vehicle-command` to `0.4.1` by digest. The MCP container health-checks `GET /healthz`. Send `Authorization: Bearer <token>`. Tokens must be at least 16 characters.

Optional `TESLA_SNAPSHOT_WEBHOOK_URL` posts snapshot changes to an operator endpoint. The URL must be https, must not include credentials, and must not resolve to loopback or private addresses. DNS is pinned to the checked address, TLS verifies the original hostname, redirects are not followed, and the request uses `TESLA_HTTP_TIMEOUT_MS`. `TESLA_SNAPSHOT_WEBHOOK_VEHICLES` can limit which VINs or display names are included. The payload never includes tokens.

Per-client sharing uses `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE`. `MCP_AUTH_TOKEN` is the single-client fallback.

## Raspberry Pi and Docker Compose

1. Install Docker. Clone the public repository:

```bash
git clone https://github.com/akashnaren/tesla-fleet-mcp.git
cd tesla-fleet-mcp
```

2. Create proxy TLS material with SANs for `tesla-http-proxy`, and install the Fleet command private key. See the proxy section below. Re-running those commands refuses to overwrite existing files.

Leave the private keys mode `0600` from creation, including when copying. On `docker compose up`, the `proxy-keys` service copies them into the `proxy-config` volume as mode `0600` owned by the proxy container user. The host user does not need to match that UID. MCP mounts only `config/tls-cert.pem`.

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
MCP_AUTH_TOKENS=[{"id":"family-phone","token":"replace-with-16plus-chars","default_vehicle":"YOUR_VIN","allowed_vehicles":["YOUR_VIN"],"read_only":true},{"id":"owner-laptop","token":"replace-with-another-16plus","allow_sensitive_commands":false}]
MCP_ALLOWED_ORIGINS=localhost,127.0.0.1
MCP_TRUST_PROXY=1
```

`MCP_AUTH_TOKEN` still works as a single-client fallback. Prefer `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE` when more than one person connects. `allowed_vehicles` must be a non-empty array of VINs or display names; a missing, empty, or misspelled profile key refuses startup. A restricted token cannot use energy-site tools unless that profile also sets `allow_energy: true`. Optional per-client `blocked_commands` is a string array of MCP tool names and is unioned with `TESLA_BLOCKED_COMMANDS`. Optional per-client `live_read_daily_cap` can only tighten `TESLA_LIVE_READ_DAILY_CAP`. Write commands append a redacted audit line; `get_command_audit_log` shows a restricted client only its own entries. Compose passes `MCP_SESSION_IDLE_TTL_MS` and `MCP_SESSION_MAX` through to the container. SIGTERM and SIGINT close the HTTP server, wait for an in-flight token refresh, and flush the token, usage, snapshot, and audit files. To load profiles from a file, set `MCP_AUTH_TOKENS_FILE`. Compose defaults that path to `/data/mcp-auth-tokens.json` on the writable `tesla-data` volume. A bind-mounted `config/mcp-auth-tokens.json` still works; the entrypoint copies it into `/data` if the `node` user cannot read the mount.

5. Start the stack:

```bash
docker compose up --build -d
```

Compose stores rotated Tesla tokens in the named volume `tesla-data` at `/data/tokens.json`, billed-call counts at `/data/usage.json`, the redacted call-friction log at `/data/call-friction.sqlite`, and proxy key material in the named volume `proxy-config`. The poller stays off unless `TESLA_POLLER=1`. MCP listens on `127.0.0.1:3000`. The image runs as `node`. The entrypoint sets `/data/tokens.json` to mode `0600` so the server can read and rotate it. Keep one running stack per token file.

On an amd64 host, place the proxy certificate and mode `0600` private keys in `./config`, then run `docker compose up --build`.

6. Publish HTTPS without requiring Tailscale on family devices.

### Tailscale Funnel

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

### Cloudflare Tunnel

Named tunnel with a stable hostname. Install `cloudflared` on Raspberry Pi OS / Debian:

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

After you know the real public hostname, set `MCP_ALLOWED_ORIGINS` in `.env` to that hostname, for example `mcp.example.ts.net` or `mcp.example.com`. Set `MCP_TRUST_PROXY=1` so rate limiting can use `CF-Connecting-IP`, `Fly-Client-IP`, or `X-Forwarded-For`. Leave it unset to use the socket address. Restart Compose so the container picks up the new origin:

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

## Share with family (same Tesla account)

A second person can use the same Tesla account and Pi server with only a bearer token. They do not run Tesla OAuth.

Compose stores client profiles in the `tesla-data` volume at `/data/mcp-auth-tokens.json`, mode `0600`, owned by `node`. The file survives container restart. The MCP root filesystem stays read-only. `MCP_AUTH_TOKENS` still wins if it is set; leave it empty when using the file.

```bash
docker compose exec mcp node dist/cli.js client add \
  --name family-phone \
  --vins YOUR_VIN \
  --default-vin YOUR_VIN \
  --read-only \
  --url https://mcp.example.com/mcp
```

The helper prints the new token once, plus a paste-ready MCP snippet. `client list` redacts tokens. `client revoke --name family-phone` removes that entry. The HTTP server reloads `MCP_AUTH_TOKENS_FILE` on each request and fails closed if the file cannot be read. Restart only when `MCP_AUTH_TOKENS` is set in the environment.

Keep the printed token out of chat logs. Do not `cat` the clients file.

## Fly.io

Use `fly.toml` as a starting point. Store Tesla credentials and MCP bearer tokens as Fly secrets. Create the volume before the first deploy:

```bash
fly volumes create tesla_data --size 1
```

`fly.toml` mounts that volume at `/data`, sets `TESLA_TOKENS_FILE=/data/tokens.json`, and enables `MCP_TRUST_PROXY=1`. Scale to one machine attached to the volume. Set `MCP_ALLOWED_ORIGINS` to the app hostname, for example `tesla-fleet-mcp.fly.dev`. Run `tesla-http-proxy` as a separate private app and set `TESLA_PROXY_URL` to that internal URL.

## Railway

1. Create a service from this repo. Railway uses the Dockerfile.
2. Set `MCP_TRANSPORT=http`, `PORT`, MCP bearer tokens (at least 16 characters), `MCP_ALLOWED_ORIGINS`, `MCP_TRUST_PROXY=1`, and the `TESLA_*` variables. The process binds `127.0.0.1` unless `MCP_BIND_HOST` is set. Docker images should set `MCP_BIND_HOST=0.0.0.0` and publish the port on the host loopback or a reverse proxy.
3. Attach a volume at `/data` and set `TESLA_TOKENS_FILE=/data/tokens.json`. Keep one replica per token file.
4. Add a second service from `tesla/vehicle-command` with the proxy key material, and point `TESLA_PROXY_URL` at it.
