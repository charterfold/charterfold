# @charterfold/mcp

Official Model Context Protocol server for [Charterfold](https://charterfold.dev).
It lets an MCP client inspect a fold and, when explicitly enabled, run
confirm-gated mutations using the same `@charterfold/core` rules, backups,
history and secret redaction as the CLI and HTTP API.

Published packages ship compiled JavaScript under `dist/` (built by
`npm run pack:release`); the workspace runs TypeScript sources directly.

## Run it

Local fold mode (default; reads the fold and adapter state directly):

```sh
npx @charterfold/mcp --fold /path/to/fold --state /path/to/state
# optional: --secrets-dir /path/to/secrets --adapter local|orca|docker|ssh --runtime-root /path/to/orca-runtime
```

Docker (stdio; mount fold/state so mutations can write when enabled):

```sh
docker run -i --rm \
  -v /path/to/fold:/fold \
  -v /path/to/state:/state \
  -e CHARTERFOLD_STATE_DIR=/state \
  ghcr.io/charterfold/charterfold-mcp:main --fold /fold --state /state
```

Remote API mode (talk to a running `charterfold-server` instead of reading files):

```sh
CHARTERFOLD_API_URL=http://127.0.0.1:8787 \
CHARTERFOLD_API_TOKEN_FILE=/run/secrets/charterfold-token \
npx @charterfold/mcp
```

Optional Streamable HTTP transport (stateless JSON-RPC responses):

```sh
charterfold-mcp --fold /path/to/fold --state /path/to/state \
  --http-host 127.0.0.1 --http-port 8790 --http-path /mcp \
  --http-token-file /run/secrets/charterfold-mcp-token
```

Credentials are read from environment variables or `0600` files only — never
from argv values (`--token-file`, `--http-token-file`, `CHARTERFOLD_API_TOKEN`,
`CHARTERFOLD_MCP_HTTP_TOKEN`).

## MCP client configuration

Local `npx` (stdio):

```json
{
  "mcp": {
    "charterfold": {
      "type": "local",
      "command": [
        "npx", "-y", "@charterfold/mcp",
        "--fold", "/path/to/fold",
        "--state", "/path/to/state"
      ]
    }
  }
}
```

Docker (stdio):

```json
{
  "mcp": {
    "charterfold": {
      "type": "local",
      "command": [
        "docker", "run", "-i", "--rm",
        "-v", "/path/to/fold:/fold",
        "-v", "/path/to/state:/state",
        "ghcr.io/charterfold/charterfold-mcp:main",
        "--fold", "/fold", "--state", "/state"
      ]
    }
  }
}
```

Enable mutations only when the client/operator intends to permit writes:

```sh
CHARTERFOLD_MCP_ENABLE_MUTATIONS=1 npx @charterfold/mcp --fold /path/to/fold --state /path/to/state
# or pass --enable-mutations
```

## Tools

Read-only tools are always available:

- `charterfold_fold`, `charterfold_validate`, `charterfold_list`,
  `charterfold_effective` — fold summary, findings, effective model policy,
  runtime/MCP metadata and secret names by name only
- `charterfold_plan`, `charterfold_models`
- `charterfold_prompt_read`, `charterfold_prompt_diff`,
  `charterfold_prompt_rewrite_preview`
- `charterfold_jobs_list`, `charterfold_job_get`, `charterfold_job_preview`
- `charterfold_history`, `charterfold_secrets`, `charterfold_status`,
  `charterfold_watch`, `charterfold_adopt_preview`
- `charterfold_capabilities_list`, `charterfold_mcp_presets_list`,
  `charterfold_skills_list`, `charterfold_templates_list`
- `charterfold_bot_config_get`, `charterfold_bot_config_preview`
- `charterfold_provision_preview`
- `charterfold_bot_remove_preview` — read-only preview of fold files/backups,
  skill grants, live container/runtime and per-bot secret source paths to remove
  (optional `removeRuntime` / `removeSecrets` flags, default true; never reads
  secret values)
- `charterfold_orca_runtime_status`, `charterfold_orca_runtime_preview` —
  read-only Orca runtime version status/preview with optional `targetVersion`
  (degrades `supported: false` when the runtime root is unconfigured or the
  adapter is not Orca)

Mutating tools are omitted from `tools/list` unless mutations are explicitly
enabled, and every call also requires `confirm: true`:

- `charterfold_apply`
- `charterfold_policy_edit`, `charterfold_prompt_edit`,
  `charterfold_prompt_restore`, `charterfold_prompt_rewrite_apply`
- `charterfold_adopt`
- `charterfold_job_create`, `charterfold_job_update`, `charterfold_job_delete`
- `charterfold_bot_restart` — restart a container-backed bot's live container
  in place; records secret-free `restart-container` history
- `charterfold_bot_remove` — remove a bot's fold desired state (backed up under
  `fold-backups/`), its live container/runtime via the active adapter, and its
  per-bot secret source files under `bots/<bot>/` (optional `removeRuntime` /
  `removeSecrets`, default true; shared secrets stay untouched); records a
  hash-only `remove-bot` history entry and never returns secret values
- `charterfold_capabilities_save`, `charterfold_mcp_presets_save`,
  `charterfold_skills_save`, `charterfold_bot_config_update`,
  `charterfold_provision_bot`
- `charterfold_orca_runtime_update` — confirm-gated Orca runtime update: download
  and verify the release tarball, build base/bot images, recreate containers,
  verify versions and configured model-catalog readiness, roll back on failure,
  and record secret-free `update-orca-runtime` history (optional
  `targetVersion`)

Every mutation keeps the core contract: preview is read-only, writes back up
old fold files under `<state>/fold-backups/`, append hash-only history entries,
and never return secret values or prompt contents in logs/history/errors.

## Auth boundary and limitations

- **stdio** trusts the local process that launches it; run it under the
  operator's own account. Fold/state file permissions are the access boundary.
- **HTTP** is loopback-first (`127.0.0.1`) with optional constant-time bearer
  token auth; there is no multi-user RBAC/OAuth in v0. Put exposed instances
  behind an authenticated reverse proxy.
- **Remote API mode** uses the HTTP API's bearer token (env or token file);
  mutation confirmation and tool gating still happen in the MCP server.
- The HTTP transport returns plain JSON-RPC JSON responses (no server-initiated
  SSE stream). It supports `initialize`, `ping`, `tools/list`, `tools/call`,
  empty `resources/list`/`prompts/list`, and JSON-RPC batches.
- No hosted MCP service, no arbitrary host shell tool, and no secret values in
  tool results, stderr, logs or errors.
