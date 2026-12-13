#!/bin/zsh
# Install Darkroom as a per-user LaunchAgent (app.darkroom.server): starts at login, restarted if it exits.
# Serves http://127.0.0.1:4310 with data in ~/Library/Application Support/Darkroom.
# Re-running it reinstalls (e.g. after `git pull` or a Node upgrade).
set -euo pipefail

LABEL="${DARKROOM_LABEL:-app.darkroom.server}"
REPO="${0:A:h:h}"
NODE="$(command -v node || true)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGS="$HOME/Library/Logs/Darkroom"
PORT="${DARKROOM_PORT:-4310}"

[[ -x "$NODE" ]] || { print -u2 "找不到 node。"; exit 1; }
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { print -u2 "需要 Node 24 或更新（现在是 $("$NODE" -v)）。"; exit 1; }
[[ -f "$REPO/server/server.mjs" ]] || { print -u2 "在 $REPO 里找不到 server/server.mjs。"; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$LOGS"
chmod 700 "$LOGS"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<< "$1"; }

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$NODE")</string>
    <string>$(xml "$REPO/server/server.mjs")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$LOGS/stdout.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOGS/stderr.log")</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"

for _ in {1..40}; do
  if curl -fsS -o /dev/null -H "Host: 127.0.0.1:$PORT" "http://127.0.0.1:$PORT/" 2>/dev/null; then
    print "暗房已安装：http://127.0.0.1:$PORT"
    print "日志：$LOGS"
    exit 0
  fi
  sleep 0.25
done
print -u2 "已安装，但 10 秒内没有响应。看看 $LOGS/stderr.log。"
exit 1
