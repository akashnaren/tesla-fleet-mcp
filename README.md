# Tesla Fleet MCP

MCP server and Agent Plugin for Tesla Fleet API reads and signed vehicle commands.

## Setup

Node 22 or newer is required.

1. Create a Tesla developer app, host the public key, and pair the virtual key. See [docs/self-host.md](docs/self-host.md).
2. Run `npx tesla-fleet-mcp init` or copy `.env.example` to a private env file.
3. Run `npx tesla-fleet-mcp doctor`.
4. Paste a snippet from `npx tesla-fleet-mcp print-config` into Claude Desktop, Cursor, or ChatGPT/Codex.

Config lives in `~/.config/tesla-fleet-mcp/config.json` or `TESLA_CONFIG_PATH`, mode `0600`, outside git. Precedence is CLI flags, then environment variables, then the XDG file, then fail-closed defaults. Never commit tokens, client secrets, VINs, or private keys.

## Use

The server speaks MCP over stdio or Streamable HTTP. Cached reads never wake the car. Location is `get_vehicle_location` only. If a tool omits `vehicle` or `vin` and exactly one allowed car is on the account, that car is used. Several cars require an explicit VIN or nickname.

Reads need no confirmation. Commands need `confirm: true`. Sensitive commands also need `TESLA_ALLOW_SENSITIVE_COMMANDS=1`. `TESLA_READ_ONLY=1` blocks every write.

Docker Compose is the self-host path. Details, safety tiers, and tool coverage are in [`docs/`](docs/).

Run `npm test` for the test suite.
