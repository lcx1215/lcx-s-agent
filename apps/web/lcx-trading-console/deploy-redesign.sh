#!/bin/bash
set -euo pipefail

cd "$HOME/Desktop/lcx-s-openclaw/apps/web/lcx-trading-console"

echo "== 1/4 定位部署 CLI =="
CLI_DIR="$(find "$HOME/.trae-cn/plugins/trae-remote-official/deployment" -maxdepth 1 -type d | sort -V | tail -1)"
CLI="$CLI_DIR/skills/deployment/scripts/trae-deploy"
if [ ! -x "$CLI" ]; then
  echo "找不到可执行的 trae-deploy: $CLI" >&2
  exit 1
fi
echo "CLI: $CLI"

echo "== 2/4 创建部署 =="
# trae-deploy requires a dedicated staging directory under the system temp dir containing
# build.sh; the FunctionWeb runtime runs it to assemble dist/ from server/ and public/.
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT
cp build.sh run.sh package.json "$STAGE_DIR/"
cp -R server public "$STAGE_DIR/"
LOG="/tmp/lcx-console-deploy-$(date +%Y%m%dT%H%M%S).log"
sh "$CLI" deployments create \
  --site-id 37n90lk8w51noqtuzzo \
  --title "LCX Agent trading console - redesign" \
  --description "Source apps/web/lcx-trading-console; simplified labels, larger fonts, cleaner layout; deploys server and public; no execution permissions" \
  --type function-web \
  --source-dir "$STAGE_DIR" \
  --execution-config "$HOME/Desktop/lcx-s-openclaw/state/finance/console-deploy-exec-config.json" \
  --app-tags 234 > "$LOG" 2>&1

echo "日志(含密钥，看完别转发分享): $LOG"
# The response embeds deploy_target_release.deployment_id (previous release) before the
# new top-level deployment_id; take the last match so wait targets the created deployment.
DEPLOY_ID="$(grep -o '"deployment_id"[[:space:]]*:[[:space:]]*"dep_[a-zA-Z0-9]*"' "$LOG" | tail -1 | grep -o 'dep_[a-zA-Z0-9]*' || true)"
if [ -z "$DEPLOY_ID" ]; then
  echo "没有在输出里解析到 deployment id，请打开日志自己看一眼顶部的 deployment_id 字段（但不要把日志内容贴出来分享）: $LOG" >&2
  exit 1
fi
echo "deployment id: $DEPLOY_ID"

echo "== 3/4 等待部署完成 =="
sh "$CLI" deployments wait --deployment-id "$DEPLOY_ID"

echo "== 4/4 推送最新快照并自检 =="
node "$HOME/Desktop/lcx-s-openclaw/scripts/operator/lcx-console-snapshot.mjs" || true
node "$HOME/Desktop/lcx-s-openclaw/scripts/operator/lcx-console-push.mjs"

curl -sI https://37n90lk8w51noqtuzzo.traesite.cn/ | head -5
echo
curl -s https://37n90lk8w51noqtuzzo.traesite.cn/api/v1/health
echo
echo "完成。deployment id: $DEPLOY_ID"
