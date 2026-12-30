#!/bin/sh
# Optional playwright-cli profile: browser automation CLI and Chromium runtime.
set -eu

if [ "${1:-}" = "--dry-run" ]; then
  echo "npm install -g @playwright/cli"
  echo "playwright install --with-deps chromium"
  exit 0
fi

npm install -g --no-audit --no-fund @playwright/cli
playwright install --with-deps chromium
npm cache clean --force
