#!/bin/sh
# Optional document conversion profile (pandoc and poppler-utils).
set -eu

if [ "${1:-}" = "--dry-run" ]; then
  echo "apt-get install -y --no-install-recommends pandoc poppler-utils"
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends pandoc poppler-utils
rm -rf /var/lib/apt/lists/*
