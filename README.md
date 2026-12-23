# Tesla Fleet MCP

Portable Tesla Fleet API Agent Plugin: MCP server, skill, OAuth helper, and signed vehicle commands through official `tesla-http-proxy`.

## What you get

- Agent Plugin files: `plugin.json`, `mcp.json`, `skills/tesla-fleet/SKILL.md`
- Env secret names are declared in `plugin.json` under `extensions["org.agent-plugins.env"].variables` because the Agent Plugins 1.0.0 manifest schema is closed and does not allow a top-level `variables` field.
- MCP tools for vehicles, commands, user, charging, energy, partner, and `tesla_status`
- Transports: `MCP_TRANSPORT=stdio` (default) and `MCP_TRANSPORT=http` (Streamable HTTP on `PORT`, default 3000)
- Safety gates: confirmations, sensitive-command allowlist, and read-only mode

## Prerequisites

1. A Tesla developer application with Fleet API access.
2. Host the app public key at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.
3. Register the partner account in each region you use.
4. Pair the virtual key: `https://www.tesla.com/_ak/<domain>`.
5. Run [tesla-http-proxy](https://github.com/teslamotors/vehicle-command) for Vehicle Command Protocol signing.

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

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts.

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

If the proxy uses a private CA, set `TESLA_PROXY_CA` to the cert file.

## Safety

| Setting | Effect |
| --- | --- |
| default `TESLA_SAFE_MODE=standard` | Reads are free. Commands need `confirm: true`. |
| `TESLA_ALLOW_SENSITIVE_COMMANDS=1` | Allows `door_unlock`, `actuate_trunk`, `remote_start_drive`, `window_control`, `erase_user_data` when `confirm: true`. |
| `TESLA_READ_ONLY=1` | Hard-blocks every write. |

## Docker

Place proxy certs and the fleet private key in `./config` (`tls-cert.pem`, `tls-key.pem`, `fleet-key.pem`), then:

```bash
docker compose up --build
```

The MCP container listens on Streamable HTTP at `http://localhost:3000/mcp` and health at `/healthz`. Send `Authorization: Bearer $MCP_AUTH_TOKEN`.

## Fly.io

Use `fly.toml` as a starting point. Store Tesla credentials and `MCP_AUTH_TOKEN` as Fly secrets. Run `tesla-http-proxy` as a separate private app and set `TESLA_PROXY_URL` to that internal URL.

## Railway

1. Create a service from this repo. Railway uses the Dockerfile.
2. Set `MCP_TRANSPORT=http`, `PORT`, `MCP_AUTH_TOKEN`, and the `TESLA_*` variables.
3. Add a second service from `tesla/vehicle-command` with the proxy key material, and point `TESLA_PROXY_URL` at it.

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
