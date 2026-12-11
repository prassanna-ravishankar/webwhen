#!/bin/sh
# Shadow container entrypoint: trust Cloudflare's HTTPS interception CA, start the
# Cloud SQL Auth Proxy when CLOUDSQL_INSTANCE is set, then exec the service.
set -eu

# Python clients use certifi, not the system store, so build one bundle with both.
CF_CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
i=0
while [ ! -f "$CF_CA" ] && [ "$i" -lt 30 ]; do i=$((i + 1)); sleep 1; done
[ -f "$CF_CA" ] || { echo "shadow: interception CA missing at $CF_CA" >&2; exit 1; }
BUNDLE=/tmp/shadow-ca-bundle.pem
cat "$(/app/.venv/bin/python -c 'import certifi; print(certifi.where())')" "$CF_CA" > "$BUNDLE"
export SSL_CERT_FILE="$BUNDLE" REQUESTS_CA_BUNDLE="$BUNDLE" CURL_CA_BUNDLE="$BUNDLE"

if [ -n "${CLOUDSQL_INSTANCE:-}" ]; then
  umask 077
  printf '%s' "${GCP_SA_KEY:?GCP_SA_KEY is required with CLOUDSQL_INSTANCE}" > /tmp/sa.json
  unset GCP_SA_KEY
  cloud-sql-proxy --structured-logs --port=5432 --credentials-file=/tmp/sa.json \
    "$CLOUDSQL_INSTANCE" &
  /app/.venv/bin/python - <<'PY'
import socket, sys, time
for _ in range(60):
    try:
        socket.create_connection(("127.0.0.1", 5432), timeout=1).close()
        sys.exit(0)
    except OSError:
        time.sleep(1)
sys.exit("shadow: Cloud SQL proxy did not open 127.0.0.1:5432")
PY
fi

exec "$@"
