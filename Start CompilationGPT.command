#!/bin/bash
# Starts CompilationGPT and opens it in your browser. Close this window to stop it.
cd "$(dirname "$0")" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$($b shellenv)"; done
if ! command -v node >/dev/null 2>&1; then echo "Node isn't installed yet: double-click 'Setup Mac' first."; read -r -p "Press Enter to close."; exit 1; fi
export PORT="${PORT:-3000}"
( sleep 2; open "http://localhost:$PORT" ) &
node server.js
