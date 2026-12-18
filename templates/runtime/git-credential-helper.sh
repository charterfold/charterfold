#!/bin/sh
# Generic git credential helper template (no secret values embedded).
# Configure CHARTERFOLD_GIT_TOKEN_FILE to the mounted 0600 token path.
set -e

case "$1" in
  get)
    SECRET_FILE="${CHARTERFOLD_GIT_TOKEN_FILE:-/run/secrets/github_token}"
    if [ -r "$SECRET_FILE" ]; then
      IFS= read -r token < "$SECRET_FILE" || true
      if [ -n "$token" ]; then
        printf 'username=x-access-token\npassword=%s\n' "$token"
      fi
      unset token
    fi
    ;;
esac
