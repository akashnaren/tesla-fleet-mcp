# OAuth helper

The helper CLI prints the Tesla authorize URL, exchanges a callback code, refreshes tokens, and prints the virtual-key pairing URL.

```bash
npm ci

# Print the Tesla authorize URL
npx tesla-fleet-mcp auth url --redirect-uri http://localhost:8765/callback

# Exchange the callback code. Writes TESLA_TOKENS_FILE and does not print the refresh token.
npx tesla-fleet-mcp auth exchange --code "$CODE" --redirect-uri http://localhost:8765/callback

# Refresh and rotate tokens
npx tesla-fleet-mcp auth refresh

# Print the virtual-key pairing URL
npx tesla-fleet-mcp auth pair --domain example.com
```

`--redirect-uri` must exactly match a redirect URI registered on the Tesla developer application. Tesla rejects an unregistered value with `The 'redirect_uri' supplied is not registered for this 'client_id'.` The CLI default and the examples above use the loopback URI `http://localhost:8765/callback`. Register that exact URI on the Tesla app before using the default, or pass the callback URI you registered.

Refresh tokens are single-use. Set `TESLA_TOKENS_FILE` so rotated tokens survive process restarts. Keep one running instance per token file so two processes cannot rotate the same refresh token. `auth exchange` writes that file and does not print the refresh token. If the file already exists, exchange refuses to overwrite it unless you pass `--replace` for a deliberate new login.

## Token file persistence

Rotated refresh tokens are written to `TESLA_TOKENS_FILE`. The server keeps one in-process refresh lock and writes the token file atomically (`0600`, `fsync`, rename). Mount a durable volume at that path and run **one instance per token file**. Two processes sharing one refresh token will invalidate each other after the first rotation. Multiple MCP clients can share the one running server.

Imported token files may contain Tesla's original `expires_in` and `obtained_at` fields instead of `expires_at`. Load uses `expires_at` when present. Otherwise it computes expiry from `obtained_at` plus `expires_in`. `obtained_at` may be Unix seconds, Unix milliseconds, or an ISO-8601 timestamp. If those fields are missing and the access token is a JWT, the JWT `exp` claim is used. If expiry cannot be determined, the access token is treated as expired and the existing refresh path runs.

## Regions

- `na`: `https://fleet-api.prd.na.vn.cloud.tesla.com`
- `eu`: `https://fleet-api.prd.eu.vn.cloud.tesla.com`
- `cn`: `https://fleet-api.prd.cn.vn.cloud.tesla.cn`

Token refresh uses `https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token`.
