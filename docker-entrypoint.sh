#!/bin/sh
set -eu

if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown node:node /data || true
  if [ -f /data/tokens.json ]; then
    chown node:node /data/tokens.json || true
    chmod 600 /data/tokens.json
  fi
  if [ -f /data/usage.json ]; then
    chown node:node /data/usage.json || true
  fi
  if [ -f /data/mcp-auth-tokens.json ]; then
    chown node:node /data/mcp-auth-tokens.json || true
    chmod 600 /data/mcp-auth-tokens.json
  fi
  if [ -n "${MCP_AUTH_TOKENS_FILE:-}" ] && [ -f "$MCP_AUTH_TOKENS_FILE" ]; then
    if ! su-exec node test -r "$MCP_AUTH_TOKENS_FILE"; then
      cp "$MCP_AUTH_TOKENS_FILE" /data/mcp-auth-tokens.json
      chown node:node /data/mcp-auth-tokens.json
      chmod 600 /data/mcp-auth-tokens.json
      export MCP_AUTH_TOKENS_FILE=/data/mcp-auth-tokens.json
    fi
  fi
  if [ "${MCP_AUTH_TOKENS_FILE:-}" = "/data/mcp-auth-tokens.json" ] && [ ! -f /data/mcp-auth-tokens.json ]; then
    umask 077
    printf '[]\n' > /data/mcp-auth-tokens.json
    chown node:node /data/mcp-auth-tokens.json
    chmod 600 /data/mcp-auth-tokens.json
  fi
  exec su-exec node "$@"
fi

exec "$@"
