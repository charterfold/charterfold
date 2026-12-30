#!/bin/sh
# Optional git profile: installs Git and wires the generic credential helper.
set -eu

if [ "${1:-}" = "--dry-run" ]; then
  echo "apt-get install -y --no-install-recommends git"
  echo "git config --system credential.helper /usr/local/libexec/charterfold/git-credential-helper"
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends git
rm -rf /var/lib/apt/lists/*
git config --system credential.helper /usr/local/libexec/charterfold/git-credential-helper
