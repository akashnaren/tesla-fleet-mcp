# Setup

## Local stdio

```bash
git clone https://github.com/akashnaren/tesla-fleet-mcp.git
cd tesla-fleet-mcp
npm ci
npx tesla-fleet-mcp init
npx tesla-fleet-mcp doctor
npx tesla-fleet-mcp print-config
```

`npm ci` builds `dist/cli.js`. Point the host at `scripts/start-stdio.mjs`. `mcp.json` uses `${PLUGIN_ROOT}` and `${VAR}` placeholders.

`npm run pack:plugin` writes a plugin bundle under `artifacts/`.

## Self-hosted Streamable HTTP

```bash
cp .env.example .env
# Put tls-cert.pem and mode 0600 tls-key.pem and fleet-key.pem in ./config
docker compose up --build -d
curl -fsS http://127.0.0.1:3000/healthz
```

Compose reads secrets from `.env` and starts MCP with `tesla-http-proxy`. The image runs as `node`. The server binds `127.0.0.1` unless `MCP_BIND_HOST` is set. Compose sets `MCP_BIND_HOST=0.0.0.0` inside the container and still publishes `127.0.0.1:3000`. Put reverse-proxy hostnames in `MCP_ALLOWED_ORIGINS`. Authenticate `/mcp` with a bearer token of at least 16 characters.

Share one server with several people by setting `MCP_AUTH_TOKENS` or `MCP_AUTH_TOKENS_FILE`. `tesla-fleet-mcp client add|list|revoke` writes the tokens file.

OAuth, proxy keys, Fly.io, and Railway are in [self-host.md](self-host.md). Rollback steps are in [rollback.md](rollback.md).
