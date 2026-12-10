#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
go_bin="${GO:-go}"
export GOTOOLCHAIN=local
export CGO_ENABLED=0
release_version=1.0.1
mkdir -p dist
platforms=(linux-amd64 linux-arm64 darwin-amd64 darwin-arm64)
if (( $# )); then platforms=("$@"); fi
manifest="dist/manifest.json.tmp"
printf '{"version":"%s","protocol":1,"artifacts":[' "$release_version" > "$manifest"
comma=''
for platform in "${platforms[@]}"; do
  case "$platform" in linux-amd64|linux-arm64|darwin-amd64|darwin-arm64) ;; *) printf 'Unsupported platform: %s\n' "$platform" >&2; exit 1;; esac
  filename="codex-phone-node-host-$platform"
  GOOS="${platform%-*}" GOARCH="${platform#*-}" "$go_bin" build -buildvcs=false -trimpath -ldflags="-s -w -X main.version=$release_version" -o "dist/$filename" .
  if command -v sha256sum >/dev/null 2>&1; then
    checksum=$(sha256sum "dist/$filename" | cut -d ' ' -f 1)
  else
    checksum=$(shasum -a 256 "dist/$filename" | cut -d ' ' -f 1)
  fi
  printf '%s{"platform":"%s","filename":"%s","sha256":"%s"}' "$comma" "$platform" "$filename" "$checksum" >> "$manifest"
  comma=','
done
printf ']}\n' >> "$manifest"
mv "$manifest" dist/manifest.json
