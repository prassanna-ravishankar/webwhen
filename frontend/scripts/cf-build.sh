#!/usr/bin/env bash
#
# Build the frontend for Cloudflare Workers (@opennextjs/cloudflare) into
# .open-next/, then write the assets _headers file
# (scripts/cf-assets-headers.mjs). NEXT_PUBLIC_* values are inlined at build
# time, so each environment needs its own build. They are read from the
# docker --build-arg list in .github/workflows/<env>.yml, the same source the
# GKE image uses (check-public-env-parity.sh keeps it equal to Helm), plus
# NEXT_PUBLIC_WEBWHEN_NO_ADMIN=1: admin is not ported to Cloudflare.
#
# Usage (Node >= 22, which wrangler needs):
#   ./scripts/cf-build.sh staging      # then: npx wrangler deploy --env staging
#   ./scripts/cf-build.sh production   # then: npx wrangler deploy
#
# Any NEXT_PUBLIC_* already set in the environment wins, e.g. to point a
# local preview at the API Worker under wrangler dev:
#   NEXT_PUBLIC_API_BASE_URL=http://localhost:8787 ./scripts/cf-build.sh staging
#   npx opennextjs-cloudflare preview --env staging --port 8788

set -euo pipefail

cd "$(dirname "$0")/.."

case "${1:-}" in
  production | staging) WORKFLOW="../.github/workflows/$1.yml" ;;
  *)
    echo "usage: $0 production|staging" >&2
    exit 2
    ;;
esac

if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  echo "cf-build: wrangler needs Node >= 22 (this is $(node -v))" >&2
  exit 1
fi

# build_arg KEY: the KEY=value line of the workflow's build-args block.
build_arg() {
  local value
  value="$(grep -E "^[[:space:]]+$1=" "$WORKFLOW" | head -n1 | sed -E "s|^[[:space:]]+$1=||; s|[[:space:]]+$||")"
  if [ -z "$value" ]; then
    echo "cf-build: no $1 build-arg in $WORKFLOW" >&2
    exit 1
  fi
  printf '%s' "$value"
}

for key in NEXT_PUBLIC_API_BASE_URL NEXT_PUBLIC_SITE_ORIGIN NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY \
  NEXT_PUBLIC_POSTHOG_API_KEY NEXT_PUBLIC_POSTHOG_HOST; do
  if [ -z "${!key:-}" ]; then
    value="$(build_arg "$key")"
    export "$key=$value"
  fi
done
export NEXT_PUBLIC_WEBWHEN_NO_ADMIN="${NEXT_PUBLIC_WEBWHEN_NO_ADMIN:-1}"
export NEXT_TELEMETRY_DISABLED=1

npx opennextjs-cloudflare build
node scripts/cf-assets-headers.mjs
