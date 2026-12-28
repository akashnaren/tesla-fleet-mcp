#!/bin/sh
set -eu

# Official tesla/vehicle-command image runs as this non-root user.
PROXY_UID=65532
PROXY_GID=65532

mkdir -p /dst

for key in tls-key.pem fleet-key.pem; do
  if [ ! -f "/src/$key" ]; then
    echo "missing /src/$key" >&2
    exit 1
  fi
  mode=$(stat -c %a "/src/$key")
  if [ "$mode" != "600" ]; then
    echo "/src/$key must be mode 0600" >&2
    exit 1
  fi
  cp "/src/$key" "/dst/$key"
  chown "$PROXY_UID:$PROXY_GID" "/dst/$key"
  chmod 600 "/dst/$key"
done

if [ ! -f /src/tls-cert.pem ]; then
  echo "missing /src/tls-cert.pem" >&2
  exit 1
fi
cp /src/tls-cert.pem /dst/tls-cert.pem
chmod 644 /dst/tls-cert.pem
