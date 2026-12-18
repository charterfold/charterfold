#!/bin/sh
# Optional pinned Python libraries profile installed into /opt/charterfold/venv.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REQUIREMENTS="$SCRIPT_DIR/python-tools.requirements.txt"

if [ "${1:-}" = "--dry-run" ]; then
  echo "python3 -m venv /opt/charterfold/venv"
  echo "pip install --no-cache-dir -r ${REQUIREMENTS}"
  exit 0
fi

python3 -m venv /opt/charterfold/venv
/opt/charterfold/venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check -r "$REQUIREMENTS"
