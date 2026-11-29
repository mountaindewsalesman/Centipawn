#!/bin/bash
# macOS: double-click to start Chess Analyzer
cd "$(dirname "$0")"
if command -v python3 >/dev/null 2>&1; then
  exec python3 server.py
else
  echo "Python 3 is needed to run the local server."
  echo "Install it from https://www.python.org/downloads/ (or run: xcode-select --install), then try again."
  read -n 1 -s -r -p "Press any key to close."
fi
