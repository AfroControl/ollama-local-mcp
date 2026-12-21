#!/bin/sh
# Fail-open launcher for pixel-agents-hook.mjs (safe in Flatpak / nvm / fnm / volta / minimal PATH).
# Always writes 0 bytes to stdout and exits 0 if Node.js is unavailable or fails,
# so a PreToolUse observability hook can NEVER block tool execution or bypass permissions.

case "$0" in
  */*) SCRIPT_DIR=$(CDPATH= cd -- "${0%/*}" 2>/dev/null && pwd) ;;
  *) SCRIPT_DIR=$(pwd) ;;
esac
HOOK_SCRIPT="$SCRIPT_DIR/pixel-agents-hook.mjs"

NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_BIN=$(command -v node)
else
  for candidate in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.fnm/node-versions/*/installation/bin/node \
    "$HOME"/.volta/bin/node \
    "$HOME"/.asdf/shims/node \
    "$HOME"/.local/bin/node \
    /usr/local/bin/node \
    /opt/homebrew/bin/node
  do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
    fi
  done
fi

if [ -n "$NODE_BIN" ] && [ -f "$HOOK_SCRIPT" ]; then
  "$NODE_BIN" "$HOOK_SCRIPT" >/dev/null 2>&1 || true
fi

exit 0
