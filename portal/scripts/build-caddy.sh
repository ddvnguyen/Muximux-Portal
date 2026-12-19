#!/usr/bin/env bash
# Build the portal Caddy binary with the modules the generated config needs:
#   - github.com/caddy-dns/cloudflare   (dns.providers.cloudflare, wildcard TLS)
#   - github.com/caddyserver/replace-response
#       (http.handlers.replace_response, M-1040 tailnet-gain badge injection)
# Requires Go + xcaddy (or downloads xcaddy via `go install`).
# Usage: portal/scripts/build-caddy.sh [output-path]   (default ./caddy)
set -euo pipefail

OUT="${1:-./caddy}"
if ! command -v xcaddy >/dev/null 2>&1; then
  echo "xcaddy not found; installing..." >&2
  go install github.com/caddyserver/xcaddy/cmd/xcaddy@latest
  export PATH="$PATH:$(go env GOPATH)/bin"
fi

xcaddy build \
  --with github.com/caddy-dns/cloudflare \
  --with github.com/caddyserver/replace-response \
  --output "$OUT"

"$OUT" list-modules | grep -E 'dns\.providers\.cloudflare|http\.handlers\.replace_response'
echo "built: $OUT"
