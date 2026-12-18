#!/bin/sh
# Generic GitHub CLI wrapper template (no secret values embedded).
# At image/container setup, set CHARTERFOLD_GH_TOKEN_FILE and
# CHARTERFOLD_GH_BIN to the mounted 0600 token path and wrapped gh binary.
set -e

SECRET_FILE="${CHARTERFOLD_GH_TOKEN_FILE:-/run/secrets/github_token}"
GH_BIN="${CHARTERFOLD_GH_BIN:-/usr/local/bin/gh-bin}"

if [ -r "$SECRET_FILE" ]; then
  IFS= read -r GH_TOKEN < "$SECRET_FILE" || true
  if [ -n "$GH_TOKEN" ]; then
    export GH_TOKEN
  fi
fi

exec "$GH_BIN" "$@"
