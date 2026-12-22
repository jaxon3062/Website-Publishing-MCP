#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
website=${WEBSITE_DIR:-../portfolio-website}
content=${CONTENT_REPO:-../portfolio-content}
[[ -d "$content/.git" ]] || { echo 'Expected a dedicated content Git checkout.' >&2; exit 1; }
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
if [[ -n ${WEBSITE_REVISION:-} ]]; then
  revision=$(git -C "$website" rev-parse --verify --end-of-options "$WEBSITE_REVISION^{commit}")
  git -C "$website" archive "$revision" | tar -x -C "$context"
else
  revision=development
  (cd "$website" && git ls-files -z --cached --others --exclude-standard |
    while IFS= read -r -d '' file; do if [[ -e $file ]]; then printf '%s\0' "$file"; fi; done |
    tar --null -T - -cf -) | tar -x -C "$context"
fi
uid=$(id -u)
[[ $uid != 0 ]] || { echo 'Run as the content checkout owner, not root.' >&2; exit 1; }
docker build --build-context "website=$context" --build-arg "WEBSITE_REVISION=$revision" \
  --build-arg "HOST_UID=$uid" --build-arg "HOST_GID=$(id -g)" -t personal-web-publish:local .
