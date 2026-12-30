#!/bin/sh
# Optional curl profile: installs the curl HTTP client CLI.
set -eu

if [ "${1:-}" = "--dry-run" ]; then
  echo "apt-get install -y --no-install-recommends curl"
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends curl ca-certificates
rm -rf /var/lib/apt/lists/*
