#!/bin/sh
# Fail-open launcher for pixel-agents-hook.mjs (safe in Flatpak / nvm / fnm / volta / minimal PATH).
# Always writes "{}\n" to stdout and exits 0 if Node.js is unavailable or fails,
# so a PreToolUse observability hook can NEVER block tool execution.

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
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
  if "$NODE_BIN" "$HOOK_SCRIPT" 2>/dev/null; then
    exit 0
  fi
fi

printf '{}\n'
exit 0
