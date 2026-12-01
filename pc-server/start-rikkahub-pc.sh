#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXE="$SCRIPT_DIR/../dist/rikkahub-pc"
if [ ! -f "$EXE" ]; then
  echo "Error: rikkahub-pc not found. Run compile:linux first."
  exit 1
fi
exec "$EXE" "$@"
