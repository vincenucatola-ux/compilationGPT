#!/bin/bash
# Starts CompilationGPT and opens it in your browser. Keep this window open while you use it; close it to stop.
cd "$(dirname "$0")" || exit 1
for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$($b shellenv)"; done
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
stop() { echo ""; echo "  $1"; echo ""; read -r -p "  Press Enter to close this window."; exit 1; }
# needs Node 18 or newer (an old nvm Node is skipped in favour of Homebrew's)
okNode() { command -v node >/dev/null 2>&1 && node -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)"; }
if ! okNode && command -v brew >/dev/null 2>&1; then export PATH="$(brew --prefix)/opt/node/bin:$(brew --prefix)/bin:$PATH"; fi
okNode || stop "Node 18+ isn't installed yet. Double-click 'Setup Mac' first, then try again."
export PORT="${PORT:-3000}"
if curl -s -o /dev/null --max-time 2 "http://localhost:$PORT/api/config"; then
  echo "  CompilationGPT is already running. Opening it..."; open "http://localhost:$PORT"; sleep 2; exit 0
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  stop "Something else on this Mac is using port $PORT. Close it (or restart the Mac) and try again."
fi
echo "  Starting CompilationGPT on http://localhost:$PORT ..."
node server.js &
SERVER=$!
for i in $(seq 1 60); do
  if curl -s -o /dev/null --max-time 1 "http://localhost:$PORT/api/config"; then open "http://localhost:$PORT"; break; fi
  kill -0 $SERVER 2>/dev/null || break
  sleep 0.5
done
wait $SERVER
stop "CompilationGPT stopped. If you didn't close it, the error is above: send a screenshot of this window."
