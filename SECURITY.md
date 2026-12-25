# Security policy

## Supported versions

Security fixes land on the current `main` branch of this repository.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the repository owner. Do not open a public issue that includes tokens, client secrets, private keys, VINs, or account data.

## Read-only default

Reads do not need confirmation. Write tools stay gated:

- Commands need `confirm: true`.
- High-impact commands also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1`.
- `TESLA_READ_ONLY=1` hard-blocks every write for every client. A per-client `read_only` profile can further restrict one token.

Ask the operator before setting `confirm: true`. Do not unlock, open a trunk, start driving, vent windows, disable Sentry Mode, change parental controls, share or revoke access, change fleet telemetry, or erase user data unless that action was explicitly requested.

Share invite codes and links grant vehicle access. They are never written to the audit log, and `share_invite_redeem` is refused for clients with `allowed_vehicles`.

## Confirmation gates

`tesla_status` and other read tools never print secrets or tokens. Location is available only through `get_vehicle_location`. `get_vehicle_data` rejects location endpoint spellings and strips location fields from live reads.

The optional poller stays off unless `TESLA_POLLER=1`. It never calls `wake_up` and never issues live `vehicle_data`.

## Snapshot webhook

`TESLA_SNAPSHOT_WEBHOOK_URL` is optional and operator-only. The webhook bypasses per-client allowlists and sends every matching vehicle's VIN and display name, plus snapshot age and charge/lock fields. It never includes tokens. Set `TESLA_SNAPSHOT_WEBHOOK_VEHICLES` to a comma-separated list of VINs or display names to limit which cars are included. An empty entry or otherwise invalid filter refuses startup. It posts only when a matching snapshot changes. The URL must be https, must not include credentials, and must not resolve to loopback, private, or IPv4-mapped private addresses. The DNS lookup used for that check is pinned to the address the webhook actually connects to, TLS still verifies the original hostname, redirects are not followed, and the request times out with `TESLA_HTTP_TIMEOUT_MS`.

## Token hygiene

- Prefer `TESLA_TOKENS_FILE` over putting a refresh token in the environment. Refresh tokens are single-use.
- `auth exchange` writes the token file and does not print the refresh token. Exchange refuses to overwrite an existing token file unless `--replace` is passed for a deliberate new login.
- Keep token files mode `0600`. Run one process or Compose stack per token file so two writers cannot rotate the same refresh token.
- Never commit `.env`, `tokens.json`, `*.pem`, or Fleet command private keys.
- Never paste refresh tokens, client secrets, or private keys into chat, logs, or issue reports.
- Host only the Fleet command **public** key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.

## Network exposure

Compose binds MCP to `127.0.0.1:3000`. Publish HTTPS with Tailscale Funnel or Cloudflare Tunnel, require a bearer token of at least 16 characters, and set `MCP_ALLOWED_ORIGINS` to the real public hostname.
