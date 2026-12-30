#!/bin/sh
# Deterministic tool profile installer for the runtime base image.
# Usage: install.sh [--dry-run] <comma-or-space-separated profiles>
set -eu

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
  shift
fi

SPEC="${1:-}"
if [ -z "$SPEC" ]; then
  exit 0
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SELECTED=""
SEEN=" "

OLD_IFS=$IFS
IFS=', '
# shellcheck disable=SC2086
set -- $SPEC
IFS=$OLD_IFS

for profile in "$@"; do
  [ -n "$profile" ] || continue
  case "$profile" in
    github-cli|scraping|document-tools|python-tools|skills) ;;
    *)
      echo "unknown tool profile: $profile" >&2
      exit 2
      ;;
  esac
  case "$SEEN" in
    *" $profile "*) continue ;;
  esac
  SEEN="${SEEN}${profile} "
  SELECTED="${SELECTED}${profile} "
done

for profile in $SELECTED; do
  script="$SCRIPT_DIR/${profile}.sh"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "profile ${profile}"
    sh "$script" --dry-run
  else
    sh "$script"
  fi
done
