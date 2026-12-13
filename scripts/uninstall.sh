#!/bin/zsh
# Remove the LaunchAgent. Data, pictures and logs stay where they are.
set -euo pipefail

LABEL="${DARKROOM_LABEL:-app.darkroom.server}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"

print "暗房的常驻服务已移除。这些没有动，需要的话手动删除："
print "  数据：$HOME/Library/Application Support/Darkroom"
print "  成品：$HOME/Pictures/Darkroom"
print "  日志：$HOME/Library/Logs/Darkroom"
