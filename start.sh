#!/bin/sh
# Linux: run ./start.sh to start Chess Analyzer
cd "$(dirname "$0")" && exec python3 server.py
