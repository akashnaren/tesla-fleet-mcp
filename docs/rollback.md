# Rollback

Keep a copy of the previous image tag, npm version, and `/data` volume before upgrading.

## Docker Compose

1. Stop the stack: `docker compose down`.
2. Restore the previous image tag or rebuild from the previous git commit.
3. If the new version wrote incompatible files under `/data`, restore the volume backup of `tokens.json`, `usage.json`, `snapshots.json`, `command-audit.jsonl`, and `call-friction.sqlite`.
4. Start the previous stack: `docker compose up -d`.
5. Check `GET /healthz` and `tesla_status`.

Do not delete the token file unless you intend to log in again. Refresh tokens are single-use.

## npm / stdio

1. Point the MCP host at the previous package version, for example `npx tesla-fleet-mcp@1.5.0`.
2. Restore the XDG config file if the new version changed it.
3. Restart the MCP host.

## Call-friction log

The SQLite files `call-friction.sqlite`, `call-friction.sqlite-wal`, and `call-friction.sqlite-shm` are local only. Rolling back the server leaves them in place. Delete them only if you want to drop friction history.
