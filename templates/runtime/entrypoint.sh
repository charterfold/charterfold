#!/bin/sh
# Generic container entrypoint template (no secret values embedded).
# Loads env-at-startup secrets from a manifest of ENV_NAME=/path/to/0600-file
# lines, then execs the container command. Values are never echoed or passed on
# argv. Optional CHARTERFOLD_SSH_KEY_FILE configures git's SSH command by path.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LOAD_HELPER="${CHARTERFOLD_LOAD_SECRET_ENV:-/usr/local/libexec/charterfold/load-secret-env.sh}"
if [ -r "$LOAD_HELPER" ]; then
  # shellcheck disable=SC1090
  . "$LOAD_HELPER"
elif [ -r "$SCRIPT_DIR/load-secret-env.sh" ]; then
  # shellcheck disable=SC1091
  . "$SCRIPT_DIR/load-secret-env.sh"
fi

load_secret_manifest() {
  manifest="$1"
  [ -r "$manifest" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    name="${line%%=*}"
    file="${line#*=}"
    case "$name" in
      ''|*[!A-Za-z0-9_]*|[0-9]*) continue ;;
    esac
    [ -n "$file" ] || continue
    load_secret_env "$name" "$file"
  done < "$manifest"
}

MANIFEST="${CHARTERFOLD_SECRET_ENV_MANIFEST:-/run/charterfold/env-at-startup.list}"
load_secret_manifest "$MANIFEST"

if [ -n "${CHARTERFOLD_SSH_KEY_FILE:-}" ] && [ -r "${CHARTERFOLD_SSH_KEY_FILE}" ]; then
  export GIT_SSH_COMMAND="ssh -i ${CHARTERFOLD_SSH_KEY_FILE} -o UserKnownHostsFile=${CHARTERFOLD_SSH_KNOWN_HOSTS_FILE:-/run/secrets/known_hosts} -o IdentitiesOnly=yes"
fi

if [ "$#" -eq 0 ]; then
  set -- /opt/example-runtime/bin/example-runtime serve
fi
exec "$@"
