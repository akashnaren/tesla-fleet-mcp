#!/bin/sh
set -eu

SRC="${1:-/import/tokens.json}"
DEST="/data/tokens.json"

if [ ! -f "$SRC" ]; then
  echo "missing $SRC" >&2
  exit 1
fi

if [ -f "$DEST" ]; then
  echo "$DEST already exists; refusing to overwrite a rotated token" >&2
  exit 1
fi

umask 077
mkdir -p /data
cp "$SRC" "$DEST"
chown node:node "$DEST"
chmod 600 "$DEST"
