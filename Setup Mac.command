#!/bin/bash
# CompilationGPT one-time setup for macOS. Double-click this file.
cd "$(dirname "$0")" || exit 1
echo ""
echo "  Setting up CompilationGPT (takes 5-15 minutes the first time)..."
echo ""

# Homebrew (installs Mac tools). It may ask for your Mac password: typing shows nothing, that's normal.
if ! command -v brew >/dev/null 2>&1; then
  if [ -x /opt/homebrew/bin/brew ]; then eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [ -x /usr/local/bin/brew ]; then eval "$(/usr/local/bin/brew shellenv)"
  else
    echo "  Installing Homebrew. Enter your Mac password if it asks."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || { echo "Homebrew install failed."; read -r -p "Press Enter to close."; exit 1; }
    eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"
  fi
fi

# Node (use nvm's if you have it), ffmpeg (with subtitle support), Python
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
# one install command, so Homebrew asks at most once (answer y)
NEED=""
if ! (command -v node >/dev/null 2>&1 && node -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)"); then
  brew list node >/dev/null 2>&1 || NEED="$NEED node"
fi
brew list ffmpeg >/dev/null 2>&1 || NEED="$NEED ffmpeg"
brew list python@3.12 >/dev/null 2>&1 || NEED="$NEED python@3.12"
if [ -n "$NEED" ]; then
  echo "  Installing:$NEED  (if it asks 'Do you want to proceed?', type y and press Return)"
  brew install $NEED || { echo "Homebrew couldn't install:$NEED"; read -r -p "Press Enter to close."; exit 1; }
fi
PY="$(brew --prefix)/opt/python@3.12/bin/python3.12"

# Whisper + downloader in a private Python folder (.venv) so nothing else on the Mac changes
[ -x .venv/bin/python ] || "$PY" -m venv .venv
.venv/bin/python -m pip install --upgrade pip -q
.venv/bin/python -m pip install -U faster-whisper yt-dlp pillow -q || { echo "Python packages failed to install."; read -r -p "Press Enter to close."; exit 1; }

echo "  Downloading the Whisper model (about 470 MB, one time)..."
.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('small', device='auto', compute_type='int8')" >/dev/null 2>&1 && echo "  Whisper ready."

# Your settings file
if [ ! -f .env ]; then cp .env.example .env; fi
if ! grep -q '^GEMINI_API_KEY=..' .env; then
  echo ""
  echo "  Last step: paste your Gemini key after GEMINI_API_KEY= in the file that just opened, then save (Cmd+S)."
  open -e .env
fi
chmod +x "Start CompilationGPT.command" 2>/dev/null
echo ""
echo "  Done. From now on, double-click 'Start CompilationGPT' to use the app."
read -r -p "  Press Enter to close this window."
