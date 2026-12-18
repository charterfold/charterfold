#!/bin/sh
# Generic secret-to-environment helper template.
# Source this file, then call: load_secret_env ENV_NAME /run/secrets/file_name
# Reads a 0600 file once without echoing the value; missing files leave the
# variable unset. Never pass secret values on argv or bake them into an image.

load_secret_env() {
  name="$1"
  file="$2"
  if [ -r "$file" ]; then
    IFS= read -r value < "$file" || true
    if [ -n "$value" ]; then
      export "$name=$value"
    fi
    unset value
  fi
}
