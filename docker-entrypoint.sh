#!/bin/sh
set -eu

if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown node:node /data || true
  if [ -f /data/tokens.json ]; then
    chown node:node /data/tokens.json || true
  fi
  exec su-exec node "$@"
fi

exec "$@"
