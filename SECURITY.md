# Security policy

## Supported versions

Security fixes land on the current `main` branch of this private repository.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the repository owner. Do not open a public issue that includes tokens, client secrets, private keys, VINs, or account data.

## Read-only default

Reads do not need confirmation. Write tools stay gated:

- Commands need `confirm: true`.
- High-impact commands also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1`.
- `TESLA_READ_ONLY=1` hard-blocks every write for every client. A per-client `read_only` profile can further restrict one token.

Ask the operator before setting `confirm: true`. Do not unlock, open a trunk, start driving, vent windows, disable Sentry Mode, or erase user data unless that action was explicitly requested.

## Confirmation gates

`tesla_status` and other read tools never print secrets or tokens. Location is available only through `get_vehicle_location`. `get_vehicle_data` rejects location endpoint spellings and strips location fields from live reads.

The optional poller stays off unless `TESLA_POLLER=1`. It never calls `wake_up` and never issues live `vehicle_data`.

## Token hygiene

- Prefer `TESLA_TOKENS_FILE` over putting a refresh token in the environment. Refresh tokens are single-use.
- `auth exchange` writes the token file and does not print the refresh token. Exchange refuses to overwrite an existing token file unless `--replace` is passed for a deliberate new login.
- Keep token files mode `0600`. Run one process or Compose stack per token file so two writers cannot rotate the same refresh token.
- Never commit `.env`, `tokens.json`, `*.pem`, or Fleet command private keys.
- Never paste refresh tokens, client secrets, or private keys into chat, logs, or issue reports.
- Host only the Fleet command **public** key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.

## Network exposure

Compose binds MCP to `127.0.0.1:3000`. Publish HTTPS with Tailscale Funnel or Cloudflare Tunnel, require a bearer token of at least 16 characters, and set `MCP_ALLOWED_ORIGINS` to the real public hostname.
