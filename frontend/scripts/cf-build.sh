#!/usr/bin/env bash
#
# Build the frontend for Cloudflare Workers (@opennextjs/cloudflare) into
# .open-next/. NEXT_PUBLIC_* values are inlined at build time, so each
# environment needs its own build. The values mirror the docker --build-arg
# lists in .github/workflows/{production,staging}.yml, plus
# NEXT_PUBLIC_WEBWHEN_NO_ADMIN=1: admin is not ported to Cloudflare. Then
# writes the assets _headers file (scripts/cf-assets-headers.mjs).
#
# Usage:
#   ./scripts/cf-build.sh staging      # then: wrangler deploy --env staging
#   ./scripts/cf-build.sh production   # then: wrangler deploy
#
# Any NEXT_PUBLIC_* already set in the environment wins, e.g. to point a
# local preview at the API Worker under wrangler dev:
#   NEXT_PUBLIC_API_BASE_URL=http://localhost:8787 ./scripts/cf-build.sh staging
#   npx wrangler dev --env staging --port 8788

set -euo pipefail

cd "$(dirname "$0")/.."

case "${1:-}" in
  production)
    : "${NEXT_PUBLIC_API_BASE_URL:=https://api.webwhen.ai}"
    : "${NEXT_PUBLIC_SITE_ORIGIN:=https://webwhen.ai}"
    : "${NEXT_PUBLIC_POSTHOG_API_KEY:=phc_aBJidBfDmxU0jaAn6K1168Ob6sGDdOc9hVImLHCTCWJ}"
    ;;
  staging)
    : "${NEXT_PUBLIC_API_BASE_URL:=https://api-staging.webwhen.ai}"
    : "${NEXT_PUBLIC_SITE_ORIGIN:=https://staging.webwhen.ai}"
    : "${NEXT_PUBLIC_POSTHOG_API_KEY:=phc_OFKCUKk0xOos42tBeoRUjmgKfp6xXqKb81tZQwxDJdc}"
    ;;
  *)
    echo "usage: $0 production|staging" >&2
    exit 2
    ;;
esac

: "${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:=pk_live_Y2xlcmsud2Vid2hlbi5haSQ}"
: "${NEXT_PUBLIC_POSTHOG_HOST:=https://eu.posthog.com}"
: "${NEXT_PUBLIC_WEBWHEN_NO_ADMIN:=1}"

export NEXT_PUBLIC_API_BASE_URL NEXT_PUBLIC_SITE_ORIGIN NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY \
  NEXT_PUBLIC_POSTHOG_API_KEY NEXT_PUBLIC_POSTHOG_HOST NEXT_PUBLIC_WEBWHEN_NO_ADMIN
export NEXT_TELEMETRY_DISABLED=1

npx opennextjs-cloudflare build
node scripts/cf-assets-headers.mjs
