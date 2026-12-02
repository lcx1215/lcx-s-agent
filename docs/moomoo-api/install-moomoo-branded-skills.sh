#!/usr/bin/env bash
# install-moomoo-branded-skills.sh
# Installs the 6 moomoo-branded skills (Search + Anomaly) from a locally
# downloaded moomoo.zip. The zip is only reachable from https://www.moomoo.com/skills/moomoo.zip
# (TLS-blocked from the agent sandbox), so the user must drop the file locally first.
#
# Usage:
#   bash install-moomoo-branded-skills.sh [path/to/moomoo.zip]
#   (default: $HOME/Downloads/moomoo.zip)
#
# It copies each skill dir into BOTH the global and the project skills roots.
set -euo pipefail

ZIP="${1:-$HOME/Downloads/moomoo.zip}"
if [[ ! -f "$ZIP" ]]; then
  echo "ERROR: moomoo.zip not found at: $ZIP" >&2
  echo "Download it from https://www.moomoo.com/skills/moomoo.zip on a network that" >&2
  echo "can reach moomoo.com, then re-run:" >&2
  echo "  bash $0 /path/to/moomoo.zip" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Unzipping $ZIP ..."
unzip -q -o "$ZIP" -d "$TMP"

# Known moomoo-branded skill directory basenames (from moomoo-install.md v2.1+ layout)
SKILLS=(
  moomoo-news-search
  moomoo-stock-digest
  moomoo-comment-sentiment
  moomoo-capital-anomaly
  moomoo-derivatives-anomaly
  moomoo-technical-anomaly
)

GLOBAL_SKILLS="$HOME/.openclaw/skills"
PROJECT_SKILLS="$(cd "$(dirname "$0")/../.." && pwd)/skills"

ok=0
for s in "${SKILLS[@]}"; do
  src="$(find "$TMP" -type d -name "$s" -print -quit || true)"
  if [[ -z "$src" ]]; then
    echo "WARN: skill dir not found inside zip: $s"
    continue
  fi
  for dest in "$GLOBAL_SKILLS" "$PROJECT_SKILLS"; do
    mkdir -p "$dest"
    cp -R "$src" "$dest/"
    echo "installed -> $dest/$(basename "$src")"
  done
  ok=$((ok + 1))
done

echo ""
echo "Done. Installed $ok/6 moomoo-branded skills to:"
echo "  $GLOBAL_SKILLS"
echo "  $PROJECT_SKILLS"
