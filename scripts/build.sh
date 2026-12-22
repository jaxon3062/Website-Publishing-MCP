#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
website=${WEBSITE_DIR:-../portfolio-website}
content=${CONTENT_REPO:-../portfolio-content}
[[ -d "$content/.git" ]] || { echo 'Expected a dedicated content Git checkout.' >&2; exit 1; }
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
files=(package.json pnpm-lock.yaml scripts src/lib/contract.ts)
if [[ -n ${WEBSITE_REVISION:-} ]]; then
  revision=$(git -C "$website" rev-parse --verify --end-of-options "$WEBSITE_REVISION^{commit}")
  git -C "$website" archive "$revision" -- "${files[@]}" | tar -x -C "$context"
else
  revision=development
  tar -C "$website" -cf - "${files[@]}" | tar -x -C "$context"
fi
uid=$(id -u)
[[ $uid != 0 ]] || { echo 'Run as the content checkout owner, not root.' >&2; exit 1; }
docker build --build-context "website=$context" --build-arg "WEBSITE_REVISION=$revision" \
  --build-arg "HOST_UID=$uid" --build-arg "HOST_GID=$(id -g)" -t portfolio-mcp:local .
