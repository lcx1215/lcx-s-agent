#!/bin/sh
# Launch DeepSeek Harness with the DeepSeek API key injected at runtime.
#
# Why this wrapper exists: launchd starts DSH directly with only DSH_HOME/PATH,
# so the deepseek provider sees no DEEPSEEK_API_KEY. The result is an empty model
# list in the UI ("暂无可用模型") even though the account has balance. The
# native app used to inject the key itself, but launchd bypasses the app.
#
# The key is read from the existing 0600 openclaw.json and exported into this
# process only. It is NEVER written into this script or the 0644 launchd plist.
set -eu

CONFIG="$HOME/.openclaw/openclaw.json"
DSH_BIN="$HOME/.dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"
NODE_BIN="/usr/local/bin/node"

if [ ! -f "$CONFIG" ]; then
  echo "dsh-launch: config missing: $CONFIG" >&2
  exit 1
fi

KEY="$(NODE_PATH= "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.env.HOME + "/.openclaw/openclaw.json";
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  const k = j?.models?.providers?.["custom-api-deepseek-com"]?.apiKey;
  if (typeof k !== "string" || k.length === 0) process.exit(2);
  process.stdout.write(k);
' 2>/dev/null)" || {
  echo "dsh-launch: could not read deepseek api key from $CONFIG" >&2
  exit 3
}

export DEEPSEEK_API_KEY="$KEY"
exec "$NODE_BIN" "$DSH_BIN" "$@"
