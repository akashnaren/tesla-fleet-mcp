# Changelog

## 1.0.0 (upcoming)

Initial private release of the Tesla Fleet MCP Agent Plugin and server.

### Added

- Agent Plugin manifests, stdio and Streamable HTTP transports, and Fleet API tools with safety gates.
- OAuth helper CLI, token-file rotation, and official `tesla-http-proxy` command signing.
- Optional cached-data poller, billed-call meter, and operator snapshot webhook.
- Docker Compose path for Raspberry Pi and other hosts.

### Changed

- Fresh checkouts can start the stdio plugin through `scripts/start-stdio.mjs`. `npm ci` runs `prepare` and builds `dist/cli.js`. The launcher rebuilds when `dist/` is missing and prints an actionable error when `node_modules` is missing.
- Release packaging writes a self-contained plugin bundle with prebuilt `dist/` and production dependencies.
- `tesla_status` treats HTTP 403 from `tesla-http-proxy` `/healthz` as TLS reachability and explains that the proxy has no `/healthz` endpoint.
- Node requirement is 22+, matching CI and the Docker image.
- Compose pins `tesla/vehicle-command` to `0.4.1` by digest. The MCP image and Compose service health-check `/healthz`.
