#!/bin/bash
# Thin wrapper: the canonical build lives in scripts/operator/lcx-console-app.ts,
# which builds BOTH front-ends (dsh main app + system dashboard) from one source.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
exec node --import "$REPO/node_modules/tsx/dist/esm/index.mjs" \
  "$REPO/scripts/operator/lcx-console-app.ts" "$@"
