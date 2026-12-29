# Rollback

Keep a copy of the previous image tag, npm version, and `/data` volume before upgrading. Fully stop the old service before starting the new one. Older versions write `snapshots.json` without the `snapshot-lock.sqlite` lock. While the service is stopped, `snapshot-lock.sqlite` and `snapshots.json.pending` are safe to delete. Do not start the previous stack until the backup is confirmed present.

## Values to preserve

Keep these process settings across the rollback:

- `TESLA_READ_ONLY=0`
- `TESLA_ALLOW_SENSITIVE_COMMANDS=1`
- `TESLA_LIVE_READ_DAILY_CAP=200`
- `TESLA_POLLER=0`
- MCP client profile id `dad`

Do not paste tokens, VINs, or bearer values into git or chat.

## Docker Compose

1. Stop the stack: `docker compose down`.
2. Confirm the `/data` backup exists and is readable. If the backup is missing, stop and restore it before continuing.
3. Restore the previous image tag or rebuild from the previous git commit.
4. If the new version wrote incompatible files under `/data`, restore the volume backup of `tokens.json`, `usage.json`, `snapshots.json`, `command-audit.jsonl`, `call-friction.sqlite`, and `call-friction.key`.
5. Confirm the backup files from step 2 are still present.
6. Start the previous stack: `docker compose up -d`.
7. Check `GET /healthz` and `tesla_status`.

Do not delete the token file unless you intend to log in again. Refresh tokens are single-use.

## npm / stdio

1. Confirm the previous config and token backup exists.
2. Point the MCP host at the previous package version, for example `npx tesla-fleet-mcp@1.5.0`.
3. Restore the XDG config file if the new version changed it.
4. Restart the MCP host.

## Call-friction log

The SQLite files `call-friction.sqlite`, `call-friction.sqlite-wal`, and `call-friction.sqlite-shm` are local only. The HMAC key file `call-friction.key` sits in the token directory, mode `0600`, even when the SQLite path is elsewhere. Rolling back the server leaves them in place. Delete them only if you want to drop friction history.
