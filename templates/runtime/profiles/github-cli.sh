#!/bin/sh
# Optional GitHub CLI profile: installs the pinned GitHub CLI and exposes it
# through the secret-free gh wrapper. Omit this profile for bots that do not
# need GitHub so they do not carry a GitHub client by default.
set -eu

GH_VERSION="${GH_VERSION:-2.63.2}"
GH_SHA256_AMD64="${GH_SHA256_AMD64:-}"
GH_SHA256_ARM64="${GH_SHA256_ARM64:-}"

if [ "${1:-}" = "--dry-run" ]; then
  echo "install gh ${GH_VERSION} from pinned release"
  echo "ln -s /usr/local/libexec/charterfold/gh-wrapper /usr/local/bin/gh"
  exit 0
fi

arch="$(dpkg --print-architecture)"
case "$arch" in
  amd64) sha="${GH_SHA256_AMD64}" ;;
  arm64) sha="${GH_SHA256_ARM64}" ;;
  *) echo "unsupported gh architecture: $arch" >&2; exit 1 ;;
esac
if [ -z "$sha" ]; then
  echo "missing pinned gh checksum for ${arch}" >&2
  exit 1
fi
archive="/tmp/gh_${GH_VERSION}_linux_${arch}.tar.gz"
curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" -o "$archive"
echo "${sha}  ${archive}" | sha256sum -c -
tar -xzf "$archive" -C /tmp
install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${arch}/bin/gh" /usr/local/bin/gh-bin
rm -rf "$archive" "/tmp/gh_${GH_VERSION}_linux_${arch}"
ln -sf /usr/local/libexec/charterfold/gh-wrapper /usr/local/bin/gh
