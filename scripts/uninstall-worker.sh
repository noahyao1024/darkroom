#!/bin/zsh
# Remove the worker's LaunchAgent. Its logs stay; its temp dir only ever holds a picture in progress.
set -euo pipefail

LABEL="${DARKROOM_WORKER_LABEL:-app.darkroom.worker}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"

print "darkroom worker 的常驻服务已移除。日志还在：$HOME/Library/Logs/Darkroom-worker"
