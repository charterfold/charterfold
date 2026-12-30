#!/bin/sh
# Optional scraping/headless-browser profile: browser runtime libraries for
# Playwright/Chromium-based scrapers. Bots without this profile do not carry
# browser libraries in the image.
set -eu

if [ "${1:-}" = "--dry-run" ]; then
  echo "apt-get install -y --no-install-recommends libnss3 libnspr4 libgbm1 libxkbcommon0 libasound2"
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdbus-1-3 libdrm2 \
  libgbm1 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libpango-1.0-0 libcairo2 libx11-6 libxcb1 libxext6 libexpat1 libasound2 fonts-liberation
rm -rf /var/lib/apt/lists/*
