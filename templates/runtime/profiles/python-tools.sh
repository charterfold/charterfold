#!/bin/sh
# Optional pinned Python libraries profile installed into /opt/charterfold/venv.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REQUIREMENTS="$SCRIPT_DIR/python-tools.requirements.txt"

if [ "${1:-}" = "--dry-run" ]; then
  echo "apt-get install -y --no-install-recommends python3 python3-venv python3-pip"
  echo "python3 -m venv /opt/charterfold/venv"
  echo "pip install --no-cache-dir -r ${REQUIREMENTS}"
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends python3 python3-venv python3-pip
rm -rf /var/lib/apt/lists/*
python3 -m venv /opt/charterfold/venv
/opt/charterfold/venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check -r "$REQUIREMENTS"
