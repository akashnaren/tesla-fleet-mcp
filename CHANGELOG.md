# Changelog

## 1.0.0 (upcoming)

Initial public release of the Tesla Fleet MCP Agent Plugin and server.

### Added

- Agent Plugin manifests, stdio and Streamable HTTP transports, and Fleet API tools with safety gates.
- OAuth helper CLI, token-file rotation, and official `tesla-http-proxy` command signing.
- Optional cached-data poller, billed-call meter, and operator snapshot webhook.
- Zero-wake workflow tools for fleet summary, trip and overnight readiness, charge-time estimates, and API budget, plus pre-flighted `prepare_for_departure` and `secure_vehicle`.
- `tesla-fleet-mcp client add|list|revoke` for `MCP_AUTH_TOKENS_FILE`.
- Docker Compose path for Raspberry Pi and other hosts.

### Changed

- Fresh checkouts can start the stdio plugin through `scripts/start-stdio.mjs`. `npm ci` runs `prepare` and builds `dist/cli.js`. The launcher rebuilds when `dist/` is missing and prints an actionable error when `node_modules` is missing.
- Release packaging writes a self-contained plugin bundle with prebuilt `dist/` and production dependencies.
- `tesla_status` treats HTTP 403 from `tesla-http-proxy` `/healthz` as TLS reachability and explains that the proxy has no `/healthz` endpoint.
- Node requirement is 22+, matching CI and the Docker image.
- HTTP responses send nosniff, no-store, and no-referrer headers. Auth-failure rate-limit buckets are memory-bounded. Read-only Fleet GET calls retry transient 429/502/503/504 and network errors; mutating commands are not auto-retried.
- Per-client `allow_sensitive_commands` can only restrict. A client token can no longer enable sensitive commands when `TESLA_ALLOW_SENSITIVE_COMMANDS` is off.
- `npm run verify` runs Z3 invariant checks in CI. Verification dependencies stay out of the production image and plugin tarball.
- Compose pins `tesla/vehicle-command` to `0.4.1` by digest. The MCP image and Compose service health-check `/healthz`.
