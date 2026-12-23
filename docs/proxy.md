# Vehicle commands and tesla-http-proxy

Reads go to the regional Fleet API. Commands go to `TESLA_PROXY_URL` when it is set. If a command requires signing and the proxy is missing, the tool returns a clear `proxy_required` error.

Start the official [tesla-http-proxy](https://github.com/teslamotors/vehicle-command):

```bash
tesla-http-proxy -tls-key tls-key.pem -cert tls-cert.pem -key-file fleet-key.pem -port 4443
```

Generate `tls-cert.pem` with subject alternative names that match every hostname clients will use, including Docker Compose service DNS:

```bash
mkdir -p config
if [ -e config/tls-key.pem ] || [ -e config/tls-cert.pem ]; then
  echo "TLS files already exist; refusing to overwrite" >&2
else
  ( umask 077
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout config/tls-key.pem -out config/tls-cert.pem -days 365 \
      -subj "/CN=tesla-http-proxy" \
      -addext "subjectAltName=DNS:localhost,DNS:tesla-http-proxy,IP:127.0.0.1"
  )
  chmod 644 config/tls-cert.pem
fi

# Copy the Fleet command private key that matches the public key already hosted for Tesla.
# Replace the source path with your existing key. Do not generate a new key if that public key is already registered.
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
else
  ( umask 077
    install -m 600 /path/to/existing/fleet-private-key.pem config/fleet-key.pem
  )
fi
```

Keep the TLS private key and Fleet command private key mode `0600` from creation, including when copying. Compose copies those keys into the `proxy-config` volume, sets them owned by the proxy image user, and leaves them mode `0600`. MCP mounts only the public proxy certificate.

Generate a Fleet command private key only if you do not already have one:

```bash
if [ -e config/fleet-key.pem ]; then
  echo "config/fleet-key.pem already exists; refusing to overwrite" >&2
  exit 1
fi
( umask 077
  openssl ecparam -name prime256v1 -genkey -noout -out config/fleet-key.pem
)
openssl ec -in config/fleet-key.pem -pubout -out config/fleet-public-key.pem
```

A newly generated key will not match a public key already hosted for Tesla. Host `config/fleet-public-key.pem` at `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem` on the domain registered with Tesla, then complete partner registration, before commands will work. Never host the private key.

If the proxy uses a private CA, set `TESLA_PROXY_CA` to the cert file. `mcp.json` passes `TESLA_PROXY_CA` and `TESLA_PROXY_INSECURE` through to the stdio server. Prefer the CA file over `TESLA_PROXY_INSECURE=1`.

`tesla-http-proxy` has no `/healthz` endpoint. When that check returns HTTP 403, `tesla_status` sets `proxy_reachable: true` and explains that the 403 confirms TLS reachability.
