#!/bin/sh
# Optional node profile: selects a Node.js major version.
# The base image ships Node; this profile switches to another requested major.
set -eu

VERSION="${TOOL_VERSION:-26}"

if [ "${1:-}" = "--dry-run" ]; then
  echo "install Node.js ${VERSION}.x runtime"
  exit 0
fi

case "$VERSION" in
  ''|*[!0-9.]*)
    echo "invalid Node.js version: $VERSION" >&2
    exit 2
    ;;
esac
if command -v node >/dev/null 2>&1; then
  current="$(node --version | sed 's/^v//')"
  case "$current" in
    "$VERSION".*|"$VERSION") exit 0 ;;
  esac
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
curl -fsSL "https://deb.nodesource.com/setup_${VERSION}.x" | bash -
apt-get install -y --no-install-recommends nodejs
rm -rf /var/lib/apt/lists/*
