#!/bin/sh
# Optional skills profile: creates a mountpoint for read-only mounted skills.
# Skills themselves are mounted at runtime; no private content is baked in.
set -eu

SKILLS_DIR="${CHARTERFOLD_SKILLS_DIR:-/home/node/.agents/skills}"

if [ "${1:-}" = "--dry-run" ]; then
  echo "mkdir -p ${SKILLS_DIR} (mount read-only skills here)"
  exit 0
fi

mkdir -p "$SKILLS_DIR"
if id -u node >/dev/null 2>&1; then
  chown node:node "$SKILLS_DIR" || true
fi
chmod 0755 "$SKILLS_DIR"
