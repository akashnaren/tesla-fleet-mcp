## OAuth helper

The helper CLI prints the Tesla authorize URL, exchanges a callback code, refreshes tokens, and prints the virtual-key pairing URL.

```bash
npm ci

# Print the Tesla authorize URL, including vehicle_charging_cmds
npx tesla-fleet-mcp auth url --redirect-uri http://localhost:8765/callback
node scripts/print-authorize-url.mjs --redirect-uri http://localhost:8765/callback

# Exchange the callback code. Writes TESLA_TOKENS_FILE and does not print the refresh token.
# --code may be the bare code, a callback URL with or without http://, or code=...&state=...
# A callback URL, including //host/callback?..., must include state. Duplicate state is rejected.
# If the paste includes state, also pass --state from auth url.
npx tesla-fleet-mcp auth exchange --code "$CODE" --redirect-uri http://localhost:8765/callback

# Refresh and rotate tokens
npx tesla-fleet-mcp auth refresh

# Print the virtual-key pairing URL
npx tesla-fleet-mcp auth pair --domain example.com
```

`--redirect-uri` must exactly match a redirect URI registered on the Tesla developer application. Tesla rejects an unregistered value with `The 'redirect_uri' supplied is not registered for this 'client_id'.` The CLI default and the examples above use the loopback URI `http://localhost:8765/callback`. Register that exact URI on the Tesla app before using the default, or pass the callback URI you registered.

The authorize URL requests `vehicle_charging_cmds` and sets `prompt_missing_scopes=true` so an existing grant can add that scope. Tesla also requires Vehicle Charging Management to be enabled on the developer application under API & Scopes; application scope changes can take up to 10 minutes. `auth url` and `scripts/print-authorize-url.mjs` print the URL, state, and requested scopes. They never print tokens or the client secret. Charging history, invoice, sessions, and `get_charging_summary` stay read-only. The same scope also covers charging location and start/stop/schedule commands, which still need `confirm: true`, and `TESLA_READ_ONLY=1` still blocks those writes.

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts. Keep one running instance per token file so two processes cannot rotate the same refresh token. The HTTP server, any server with `TESLA_LONGEVITY=1`, and any server with `TESLA_TELEMETRY_MQTT_URL` set takes `BEGIN IMMEDIATE` on `instance-lock.sqlite` in that data directory and holds the transaction for the process lifetime. A second such server on the same directory exits immediately with `instance_locked`. A process that can run a telemetry stop round refuses that round unless it holds the lock. Stdio servers with longevity off and no MQTT URL do not take this lock, so desktop MCP clients can each start their own stdio process. Refresh-token rotation takes `BEGIN IMMEDIATE` on `token-refresh-lock.sqlite` next to `TESLA_TOKENS_FILE`, re-reads the token file after the lock, and re-reads it again after `invalid_grant` before giving up. SQLite releases the lock if the holder dies, including after a container restart, so there is no PID lock file and no stale-lock takeover. CLI commands such as `odometer`, `doctor`, `auth`, and `init` do not take this lock and can run while the server is up. On `SIGTERM`, `SIGINT`, or stdio close, shutdown finishes in 5 seconds or less: snapshots flush first, an in-flight telemetry stop is capped, and a unfinished stop stays pending. `auth exchange` writes that file and does not print the refresh token. If the file already exists, exchange refuses to overwrite it unless you pass `--replace` for a deliberate new login.

## Stored odometer reset

If a cluster replacement makes the true odometer lower than the stored last-live value, replace the stored value with:

```bash
npx tesla-fleet-mcp odometer reset --reset --vehicle 5YJ3E1EA1KF000001 --miles 1200
```

`--reset` and `--vehicle` are required. `--miles` must be a plain decimal with no leading or trailing whitespace. `TESLA_READ_ONLY=1`, including `read_only` in the config file, refuses the reset. Cached and live reads never take this path. After a reset, cached readings cannot replace the stored value until the first live reading. That live reading replaces the stored value even when it is lower, but only when its Tesla timestamp is present, not more than 5 minutes in the future, and not earlier than the reset. A missing, future, or earlier timestamp keeps the hold and logs `odometer_reset_live_rejected` with no values. The first live reading is also rejected when it is `0` after a positive reset, or when it drops by more than 10% of the reset value. That rejection keeps the marker, writes an audit row with reason `live_after_reset_implausible`, and logs `odometer_reset_live_implausible` with no values. An accepted first live read writes the audit row, stored value, and marker clear in one SQLite transaction. Snapshots, including `vehicle_state.odometer`, always show the stored value. Startup rewrites the snapshot file when reconciliation changes a stored odometer. Snapshot writes take `BEGIN IMMEDIATE` on `snapshot-lock.sqlite` next to the data directory, write `snapshots.json` with temp file, `fsync`, and rename, then commit. That lock file holds no vehicle data, uses `journal_mode=DELETE`, and stays mode `0600`. The call-friction SQLite store is separate, so a snapshot write does not block odometer or call-log writes. The server sets the lock database `busy_timeout` to 0, tries `BEGIN IMMEDIATE`, and retries with jittered `setTimeout` backoff for up to 5 seconds. That wait does not block the event loop. The CLI may keep the blocking 5 second busy wait. SQLite releases that lock if the holder dies, so there is no PID lock file and no stale-lock recovery. Startup removes a leftover `snapshots.json.lock` from an older version. Snapshot files stay mode `0600`. If `odometer reset` commits the SQLite value and then times out waiting for the snapshot lock, the command prints the stored miles, prints `{"snapshot":"deferred"}`, and exits `3`. A successful snapshot write prints `{"snapshot":"written"}` and exits `0`. A server snapshot write that still cannot take the lock after 5 seconds stays pending and retries in the background until it is written or replaced by a newer snapshot for that vehicle. Tool results that write a snapshot include `snapshot: "written"`, `"deferred"`, or `"pending_retry"`. Cached snapshot reads do not wait on the write lock. They return the last committed snapshot file. On `SIGTERM` or `SIGINT`, the server waits up to 1 second for the snapshot lock. If the lock is still held, unwritten snapshots are saved immediately to `snapshots.json.pending` and replayed at the next startup, after the stored odometer overlay. A pending snapshot with the same timestamp as the on-disk snapshot does not replace it. A deferred `odometer reset` waits once for the snapshot lock, then exits. While the service is stopped, `snapshot-lock.sqlite` and `snapshots.json.pending` are safe to delete. Reset audit rows stay in the call-friction SQLite store for 90 days.

## Snapshot lock upgrade

Fully stop the old service before starting the new one. Older versions write `snapshots.json` without the SQLite `BEGIN IMMEDIATE` lock, so an overlapping old process can overwrite a locked write from the new version. After the old process has exited, start the new service. Startup deletes a leftover `snapshots.json.lock` from the old PID-lock versions.

## Token file persistence

Rotated refresh tokens are written to `TESLA_TOKENS_FILE` as soon as the token response arrives, under the refresh lock, with an atomic `0600` temp write, `fsync`, and rename. A crash after Tesla rotates the token still loses the new token if it happens before that response arrives, or after the response arrives and before the first write to `TESLA_TOKENS_FILE` finishes. Mount a durable volume at that path and run **one instance per token file**. The HTTP server, any server with longevity on, and any server with `TESLA_TELEMETRY_MQTT_URL` set enforces that with `instance-lock.sqlite` in the data directory. Refresh-token rotation also takes a cross-process SQLite lock and re-reads the token file after `invalid_grant`. Multiple MCP clients can share the one running server.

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

## Longevity telemetry

Optional. Off unless `TESLA_LONGEVITY=1`. Existing installs need no new env vars. This server never wakes a car for longevity data.

Tesla Fleet Telemetry can stream pack thermistor min/max, brick voltage min/max, drive-unit stator temperatures, charge state, cable type, usable SoC, odometer, and TPMS. Those pack, brick, and motor fields are not in `vehicle_data` or `vehicle_data_cached`.

Cars speak protobuf over mTLS WebSocket to Tesla's official `tesla/fleet-telemetry` server. That public hop terminates the vehicle client certificate. The reference server then publishes each field as its own MQTT message on topic `telemetry/<VIN>/v/<field>`, with a JSON-encoded field value as the body. This receiver segments those per-field messages per VIN. A new sample starts when a field repeats in the open sample, or when the gap since the last message for that VIN exceeds 1 second. The open sample flushes on segment close or after 2 seconds. Each MQTT sample is stamped with the first message's receive time and `ts_source: "receive"`. fleet-telemetry v0.10.2 metric messages do not carry `CreatedAt`, `timestamp`, or any other payload-level time in the topic or body; that timestamp is on the protobuf Payload and on connectivity or error MQTT payloads. A burst whose later payload only sends changed fields that do not repeat a name already in the open sample, and that arrives within 1 second, cannot be separated from the earlier payload. Mosquitto listens only on the internal Compose network, with no published port. This MCP process subscribes to that local hop. The car-to-reference-server hop needs mTLS. The reference-server-to-receiver hop is local and unexposed.

The Compose `longevity` profile starts the pinned reference server and broker. The default stack is unchanged. Broker passwords are supplied at deploy time and are not stored in the repo. The older `TESLA_TELEMETRY_RECEIVER` JSON push stays off by default. It is not the car protocol. When longevity is off, that bearer path has no receive window: the window check is not called, and a payload is accepted at any hour. When longevity is on, that bearer path returns 503 outside the receive window. When longevity is on, the bearer path also fails closed like MQTT: an empty `TESLA_ALLOWED_VINS` stores nothing, and a VIN outside that list is dropped and never stored.

Read local history from `tesla://vehicles/longevity`. Results honor `TESLA_ALLOWED_VINS` and per-client allowlists. When longevity is off, set `TESLA_ALLOWED_VINS` to protect other cars on the account.

Deploy steps, hostname options, partner registration, and virtual-key pairing follow. That runbook is documentation only.

## Receive window

The longevity receiver accepts samples from 7 AM up to 8 PM `America/Los_Angeles`, DST-aware. That window is the inverse of the 8 PM–7 AM rest window used by SQLite maintenance (`isPacificRestWindow`). Startup refuses a wrapped range, equal hours, a 24-hour range, a bad time zone, or any zone other than `America/Los_Angeles`. Payloads that arrive while the window is closed are dropped on the longevity MQTT path. When longevity is off, the old bearer receiver does not consult the receive window at all. When longevity is on, the bearer receiver returns 503 outside the window.

Dropping a payload does not by itself decide the Tesla bill. See the billing section.

## Configured fields and interval

When longevity is on, `fleet_telemetry_config_create` accepts only this field set:

- Pack temperature: `ModuleTempMin`, `ModuleTempMax`
- Motor temperature: `DiStatorTempF`, `DiStatorTempR`, `DiStatorTempREL`, `DiStatorTempRER`
- Brick voltage: `BrickVoltageMin`, `BrickVoltageMax`
- Charge state and type: `DetailedChargeState`, `ChargingCableType`, `FastChargerPresent`
- `Soc`, `Odometer`
- TPMS pressure: `TpmsPressureFl`, `TpmsPressureFr`, `TpmsPressureRl`, `TpmsPressureRr`
- TPMS last-seen time: `TpmsLastSeenPressureTimeFl`, `TpmsLastSeenPressureTimeFr`, `TpmsLastSeenPressureTimeRl`, `TpmsLastSeenPressureTimeRr`

Tesla's Available Data list names those last-seen fields as timestamps. The matching `vehicle_data` fields are `vehicle_state.tpms_last_seen_pressure_time_fl`, `_fr`, `_rl`, and `_rr`. The fleet-telemetry v0.10.2 proto lists `TpmsLastSeenPressureTimeFl=81`, `Fr=82`, `Rl=83`, and `Rr=84`. The Value oneof in that proto has no timestamp arm, so a car may send a unix-seconds number, a numeric or RFC3339 string, or a `{seconds, nanos}` object. MQTT from the pinned reference server JSON-encodes that value on `telemetry/<VIN>/v/<field>`.

Each stored MQTT sample keeps `recorded_at` as the first message's receive time and `ts_source: "receive"`. The tyre read time is `tpms_read_at`, the oldest of the four last-seen times on the latest sample. Tesla's docs say timestamp fields report incorrectly, and that treating the reported value as Pacific Time yields the vehicle's local time. This server stores the reported value and does not shift it. Extra decoded fields such as `BatteryLevel`, `EnergyRemaining`, `Gear`, and `ChargeState` are dropped.

`include_fields`, `resend_interval_seconds`, and `alert_types` are refused. The preferred interval is 60 seconds. If the worst-case monthly count for every allowed car would reach the signal cap, the server raises `interval_seconds` until the worst case stays under the cap. It does not assume a value rarely changes.

Fleet size is the `TESLA_ALLOWED_VINS` count when that list is set, otherwise the VIN count on the create call.

## Worst-case monthly cost

Streaming is 150,000 signals per $1. The hard cap is 374,999 signals, strictly under $2.50, which is under 25% of the $10 monthly discount. The cap is shared by every car. `TESLA_TELEMETRY_SIGNAL_BUDGET` cannot raise it.

Worst case counts every configured field as emitted once per interval for 24 hours a day and 31 days, plus one initial emit. A 31-day month is 2,678,400 seconds. The receive window stays 7 AM–8 PM. The bill is sized for 24 hours because a car can buffer signals while the receiver is down and Tesla bills those signals when they are delivered.

| Allowed cars | Fields | 60 s worst case | Interval used | Worst-case signals | Worst-case USD |
| --- | --- | --- | --- | --- | --- |
| 1 | 21 | 937,461 signals, $6.250 | 150 s | 374,997 | $2.500 |
| 2 | 21 | 1,874,922 signals, $12.499 | 301 s | 373,800 | $2.492 |
| 3 | 21 | 2,812,383 signals, $18.749 | 451 s | 374,220 | $2.495 |

60 seconds cannot stay under the cap for this 21-field set, including a single car. The server lengthens the interval.

## Billing and re-send while the receiver is unreachable

Tesla's Fleet Telemetry overview says a vehicle that loses the server buffers 5,000 messages, at least 2,500 seconds of data, retries with backoff up to 30 seconds, and delivers the buffered messages after reconnect. Client version 1.0.0 added `delivery_policy: latest`, which resends data the server has not acknowledged. Billing and Limits says each streamed signal is charged.

Tesla's public docs do not say that an unreachable receiver pauses the bill. A signal that is later delivered is a streamed signal. A local drop after delivery does not remove that charge.

A Tesla engineer wrote on [fleet-telemetry issue 246](https://github.com/teslamotors/fleet-telemetry/issues/246) that if the vehicle sleeps before it reconnects, buffered messages are not sent and are not billed. That comment is not in the Fleet API reference. The safe reading is: expect a bill for anything the car delivers after the receiver returns, including the overnight buffer, and do not treat the closed window as a billing stop.

The code cap limits fields and intervals for a 24-hour, 31-day worst case. Longevity creates refuse `delivery_policy`, `resend_interval_seconds`, and `include_fields`, so this server does not ask cars to resend unacknowledged data or to attach extra fields. If `TESLA_ALLOWED_VINS` grows after a car was configured, the next create must include every car this server already configured, in one call, so each interval matches the new fleet size. A create that updates only the new car is refused. `telemetry-budget.json` stores VINs as HMAC-SHA256, including when longevity is off. `fleet_telemetry_config_create` still applies the monthly budget when longevity is off. Observed ingest at 90% of the cap reads `fleet_telemetry_config` for every allowed VIN, without `wake_up`, and deletes every active config, including a config created outside this server. A failed delete is retried with bounded backoff: 50 ms, then 100 ms, then 200 ms. After four failed attempts in one stop round, the next round waits through a cooldown that starts at 15 minutes and doubles up to 6 hours. During that cooldown the Tesla telemetry config stays active and keeps billing. That cooldown is stored in `telemetry-budget.json`, so a restart does not reset it. A timer retries the pending stop even when no new telemetry arrives, and both the MQTT and bearer paths re-arm that timer on start. Concurrent timer, startup, bearer, and MQTT retries join one in-flight stop round. The pending stop is written to `telemetry-budget.json` before the first delete round starts, so a restart resumes that stop without waiting for another ingest. An expired pending stop runs in the background, so startup and ingest do not wait on a slow Tesla API. If a restart finds a pending stop and `TESLA_ALLOWED_VINS` is empty, the stop stays pending, a warning is logged at most once per 10 minutes with a suppressed count, and status shows that no delete was sent. The stop flag is set only after every allowlisted delete succeeds or the config is already inactive, and it is recorded against the UTC month the 90% threshold was hit. A stop that failed at month end keeps retrying with the cooldown instead of waiting for 90% of the next month. Tesla's [Billing and Limits](https://developer.tesla.com/docs/fleet-api/billing-and-limits) page says billing cycles are monthly and begin on the first day of the month, and it does not name a timezone. This server already keys the signal budget and API usage months on UTC, so a successful stop recorded for the previous month does not block a later 90% stop in the new month. A sleeping car may keep an old config until it next connects. After a successful stop, the process caches the stopped state and does not re-read Tesla config on later messages in that UTC month. A config created outside this server can keep billing above the plan until that 90% stop runs. Longevity telemetry refuses to start unless `TESLA_ALLOWED_VINS` is set and non-empty. The stop, and telemetry config create or delete while longevity is on, only touch allowlisted VINs.

## Per-cell and related limits

Tesla does not publish per-cell voltages. Brick min/max are the finest voltage signals. There is no full brick map and no dedicated phantom-drain field. Phantom drain is the drop in parked `Soc` while `DetailedChargeState` is not charging and odometer has not increased. Drive-unit temperature here is stator temperature. Front and rear-left/rear-right stator fields are absent on cars that do not have those drive units.

## SQLite

Samples go in `longevity.sqlite`, separate from `call-friction.sqlite`. Each file keeps its own 50 MB cap for DB+WAL+SHM. The longevity store uses `journal_size_limit=5242880`, `wal_checkpoint(TRUNCATE)`, `auto_vacuum=INCREMENTAL` (never full `VACUUM`), `synchronous=NORMAL`, and `temp_store=MEMORY`. Rows older than 90 days are pruned. Size prune starts at 40 MB and aims for about 35 MB. Writes skip when free space is under 15% or 500 MB. Routine maintenance waits out the 8 PM–7 AM PT rest window unless the store is over the watermark. VINs are stored as HMAC-SHA256.

## Longevity telemetry deploy runbook

Documentation only. Do not treat this file as a deploy. Placeholders are generic. No real hostname, VIN, path, or account is listed.

Nothing in this runbook has been executed against a vehicle or a host.

### What must stay true

- Longevity stays off until `TESLA_LONGEVITY=1`.
- The public telemetry port is `tesla/fleet-telemetry`. It accepts vehicle mTLS. MCP, `/healthz`, bearer `/telemetry`, and Mosquitto stay off that port.
- `TESLA_ALLOWED_VINS` lists every car that may stream. Longevity telemetry refuses to start when that list is empty.
- Config create goes through `tesla-http-proxy` so the payload is signed.
- Do not call `wake_up` to start streaming.

### Hostname and TLS

Cars open a WebSocket and present a Tesla client certificate. The terminator must see that client certificate. Tailscale Funnel and a standard Cloudflare Tunnel terminate TLS on their edge, so the vehicle certificate never reaches the telemetry server. Do not use those for this port.

Tesla's official `fleet-telemetry` server is mTLS-only and already trusts Tesla's production vehicle CA. Point the public hostname at that server. Do not point cars at this MCP process.

Options that can carry raw TCP to the telemetry process:

| Option | What it does | Typical cost |
| --- | --- | --- |
| Public DNS plus router port forward | Point `telemetry.example.com` at the host's public address and forward TCP 443 to the telemetry listener. The listener holds a public certificate for that name. The vehicle config `ca` field is that certificate chain. | Domain registration, often about $10–20 per year. Let's Encrypt certificates are free. Needs a public IP. Carrier-grade NAT blocks this. |
| TCP passthrough on a small VPS | A VPS forwards TCP 443 without decrypting it, over a private tunnel that is not Funnel, to the telemetry host. mTLS still terminates on the telemetry process. | VPS often about $4–6 per month, plus the domain. |
| Paid TCP proxy | A provider that offers TCP or TLS passthrough, not HTTP tunnel termination. | Provider-specific. Confirm the product forwards TCP and does not replace the client certificate. |

A public certificate is still required for the hostname in the vehicle config. Passthrough keeps the vehicle client certificate intact. It does not remove the need for that server certificate.

### New environment variables

All optional. Existing installs can ignore them.

| Variable | Default | Role |
| --- | --- | --- |
| `TESLA_LONGEVITY` | off | Enables the SQLite store, resource, field allowlist, and interval floor. |
| `TESLA_LONGEVITY_FILE` | beside the token file | Longevity SQLite path. |
| `TESLA_TELEMETRY_SIGNAL_BUDGET` | `374999` | May lower the cap. Cannot raise it above 374,999 signals. |
| `TESLA_TELEMETRY_BILLING_MARGIN_USD` | `0` | Extra discount reserved from the signal cap. |
| `TESLA_TELEMETRY_BUDGET_FILE` | beside the token file | Local reservation file. |
| `TESLA_TELEMETRY_RECEIVE_START_HOUR` | `7` | Inclusive start hour in the receive time zone. |
| `TESLA_TELEMETRY_RECEIVE_END_HOUR` | `20` | Exclusive end hour. `20` means the window closes at 8 PM. |
| `TESLA_TELEMETRY_RECEIVE_TZ` | `America/Los_Angeles` | Must stay `America/Los_Angeles`. Other values refuse startup. |
| `TESLA_TELEMETRY_MQTT_URL` | unset | Local broker URL, for example `mqtt://mosquitto:1883`. |
| `TESLA_TELEMETRY_MQTT_USERNAME` | unset | Subscriber username. Use `mcp-receiver`. |
| `TESLA_TELEMETRY_MQTT_PASSWORD` | unset | Subscriber password supplied at deploy time. |
| `TESLA_TELEMETRY_MQTT_TOPIC_BASE` | `telemetry` | MQTT topic base used by the reference server. |

`TESLA_TELEMETRY_RECEIVER` and `TESLA_TELEMETRY_TOKEN` remain the existing loopback JSON receiver. Do not publish that bearer port. The JSON mTLS listener is disabled.

### Receive hours and the host rest timers

The receive window is 7 AM–8 PM Pacific, the inverse of the rest window. SQLite maintenance still treats 8 PM–7 AM as the rest window.

If the host already stops services overnight, hook the telemetry units to those same timers. Do not guess unit names. Templates are in `deploy/systemd/`. The hours are not separately configurable. The receiver starts when the existing morning rest timer starts the daytime target, and stops when the evening rest timer stops that target.

`WantedBy=<daytime-rest-target>` makes an enabled unit start when that target starts. `PartOf=<daytime-rest-target>` stops the unit when that target stops. `Requires=` also stops the unit if the target stops. `PartOf=` alone does not start the unit.

If the host has a daytime target:

1. List timers: `systemctl list-timers --all`
2. List services: `systemctl list-units --type=service --all`
3. Identify the existing rest timer and the service it already stops and starts. Call them `<rest-stop-timer>`, `<rest-start-timer>`, and `<existing-rest-service>`. Call the daytime target `<daytime-rest-target>`.
4. Copy `fleet-telemetry-receiver.service` and `fleet-telemetry-stack.service` to `/etc/systemd/system/`. Replace `<daytime-rest-target>` and `<repo-directory>`. Do not add hour settings.
5. Run `sudo systemctl daemon-reload`.
6. Run `sudo systemctl enable fleet-telemetry-receiver.service fleet-telemetry-stack.service`. Enable creates the `WantedBy` links. Do not start the units by hand outside the rest-timer window.
7. Confirm with `systemctl cat <rest-stop-timer>`, `systemctl cat fleet-telemetry-receiver.service`, and `systemctl show -p WantedBy,PartOf fleet-telemetry-receiver.service`.

If the host has no daytime target, use the paired timers instead. Copy `OnCalendar` from the existing morning and evening rest timers into `<morning-rest-oncalendar>` and `<evening-rest-oncalendar>`. Do not invent a second schedule.

1. Copy the receiver, stack, start, and stop units and both timers to `/etc/systemd/system/`. Replace `<repo-directory>` and the two `OnCalendar` placeholders. Delete the `Requires=`, `PartOf=`, `After=`, and `WantedBy=` lines that name `<daytime-rest-target>`.
2. Run `sudo systemctl daemon-reload`.
3. Run `sudo systemctl enable --now fleet-telemetry-receiver-start.timer fleet-telemetry-receiver-stop.timer`.
4. Confirm with `systemctl cat <rest-start-timer>` and `systemctl cat fleet-telemetry-receiver-start.timer` that both use the same `OnCalendar`.

The in-process window still drops samples if the process is up outside those hours. This runbook was not executed on a host.

### Partner registration

Tesla's getting-started guide:

1. Create the developer application and host the prime256v1 public key at `https://developer-domain.example/.well-known/appspecific/com.tesla.3p.public-key.pem`.
2. Call the partner register endpoint once for each region of operation.
3. Keep the private key off that domain. `tesla-http-proxy` uses it to sign commands and telemetry configs.

Registration does not pair the key to a car.

### Virtual key, per car

Tesla's virtual-key developer guide says the public key must be added by a trusted user, and that vehicles outside the B2B program do not let Tesla add the key remotely. Pairing steps from that guide:

1. The user has authorized the application and granted `vehicle_device_data`, `vehicle_cmds`, or `vehicle_location`.
2. Open `https://tesla.com/_ak/developer-domain.example` in the Tesla mobile app. For one car, `https://tesla.com/_ak/developer-domain.example?vin=YOUR_VIN` is the documented optional form. Repeat for each car.
3. The user must be logged into the Tesla app with the same email used to authorize the application.
4. Confirm the key on the vehicle Locks screen. Removal is also done there.

Tesla's virtual-key guide does not say the user must be physically inside the car, and it does not say a phone key must be present. It requires a trusted user in the Tesla app. This runbook does not add a physical-presence step that Tesla's guide does not state.

Fleet Telemetry config is refused with `missing_key` until the key is on that car. Intel Atom Model S and Model X also need firmware 2025.20 or later. Other supported cars need 2024.26 or later when the config is sent through the proxy.

### After the key is on the car

1. Start `tesla/fleet-telemetry`, Mosquitto, and the MQTT subscriber only during the receive window.
2. Call `fleet_telemetry_config_create` with the longevity field set. The server raises the interval if 60 seconds would breach the cap.
3. Read `tesla://vehicles/longevity`. Do not wake the car to fill gaps.
