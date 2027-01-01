# Charterfold — v0 design brief

Charterfold is a self-hosted control plane for always-on agent bots: declarative
provisioning, versioned prompt and model governance, and operations monitoring
built for long-running bots rather than one-off agents.

**Status:** pre-alpha implementation. Fold validation, local/Orca/Docker/SSH
adapters and apply, secrets/MCP/provisioning schema, forge-neutral bot
provisioning and workload templates, the Library (CLI capabilities, MCP presets,
shared skills with per-bot grants and adapter mounting), prompt/model governance
and the review-gated prompt agent, watch checks with live Orca signals, the HTTP
API + React console, the official Docker image, and the official MCP server
(`@charterfold/mcp`) are implemented; see [Roadmap](#roadmap) and the GitHub
issues for remaining work.

## Vocabulary

| Term | Meaning |
|---|---|
| **Bot** | A named, always-on agent identity: purpose, optional repo/forge identity, runtime and prompts. |
| **Fold** | A managed group of bots on one or more hosts — the fold you tend. A fold is a directory on disk; its ordered `bots/*.yaml` files are the desired state. |
| **Charter** | The bot's `SOUL.md` — its behavioural charter and guardrails. |
| **Job** | A scheduled prompt that runs inside the bot's container, with its own cadence and checks. |
| **Adapter** | How Charterfold talks to a runtime. Orca first, then Docker/SSH (and later Kubernetes). |
| **Model policy** | The shared model selection and explicit per-bot exceptions. |
| **Drift** | The difference between what is declared and what is actually running. |

## Desired state

A fold root contains `bots/<name>.yaml` and plain Markdown prompts referenced by
those specs. Nothing generated belongs in the fold.

```yaml
apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
  githubIdentity: examplebot
runtime:
  adapter: orca
  placement: host:worker-1
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: existing-issue-work
      schedule: "0 10 * * *"
      prompt: prompts/existing-issue-work.md
monitoring:
  staleRunMinutes: 360
  alerts: [webhook:ops]
```

### `bots/v1alpha1` rules

- `apiVersion` must be `bots/v1alpha1`; `kind` must be `Bot`.
- `metadata.name` is a lowercase DNS-style label (`[a-z0-9][a-z0-9-]*`) and must
  match the file stem (`bots/<name>.yaml`). Names are unique across the fold.
- `metadata.repo`, `metadata.githubIdentity`, `metadata.forge`,
  `metadata.gitHost`, and `metadata.identity` are optional. `metadata.forge` is
  a lowercase identifier (e.g. `github`, `forgejo`), `metadata.gitHost` is a
  safe host/URL without whitespace, and `metadata.identity` is the generic
  git/forge identity. `metadata.githubIdentity` remains a legacy GitHub-specific
  alias; when both `identity` and `githubIdentity` are set they must match
  (`spec.metadata.identity-conflict`). Bots with no repo, forge, or identity at
  all are valid.
- `runtime.adapter` is a required non-empty identifier (`orca`, `docker`, `ssh`,
  `local`, …). `runtime.placement` is an optional non-empty string such as
  `host:worker-1`; `runtime.botName` is an optional lowercase runtime bot-folder
  alias (may differ from the Charterfold bot name).
- `runtime.secrets` is an optional list of unique secret names
  (`[a-z0-9][a-z0-9._-]*`). Names reference secrets; values never live in the
  fold. Adapters read values from their configured secret source and write
  them as `0600` files inside `0700` directories.
- `modelPolicy` is `shared` or an explicit mapping with a non-empty `model`
  (provider/model string) and optional lowercase `effort` for a deliberate
  exception.
- `prompts.charter` is required. `prompts.jobs` is optional; each job needs a
  unique label `name` (letters, digits, spaces or `._()&:+-`, matching live
  automation titles such as `Daily review (09:00 & 21:00)`), a 5-field numeric
  cron `schedule`, and a `prompt` path. Cron supports `*`, lists, ranges and `/step`; fields are
  minute `0-59`, hour `0-23`, day-of-month `1-31`, month `1-12`, day-of-week
  `0-7` (0 and 7 are Sunday). Jobs are independently addressable automation
  resources (stable key `bot/job`): plan emits per-job `create-job` /
  `update-job` / `remove-job` actions without forcing bot create/update, and
  independent CRUD API/CLI surfaces are implemented in
  [#30](https://github.com/charterfold/charterfold/issues/30) (see Job automation CRUD).
- Optional job automation fields: `timezone` (valid IANA timezone), `agent`
  (lowercase identifier), `model` (provider/model exception) and `effort`
  (lowercase identifier), `runsIn` (`new`/`existing`, default `new`), structured
  shell-free `precheck` (`command`, optional `args` list, optional
  `timeoutSeconds` 1–86400), and `enabled` (boolean, default `true`). Job model
  precedence: job `model` → `job-exception`; otherwise inherit the bot's
  effective model policy. Job effort precedence: job `effort` →
  `job-exception`; otherwise inherit the bot's effective effort policy (bot
  exception `effort` or `shared.effort`). `charterfold list` and
  `charterfold jobs list` expose `effectiveEffort` and `effortSource`. Plan
  tracks changes to all job fields and never executes precheck commands. Invalid fields produce stable `job.*` findings
  (`job.timezone`, `job.agent`, `job.model`, `job.effort`, `job.runs-in`,
  `job.precheck.*`, `job.enabled`).
- Prompt paths are relative to the fold root and confined to it: absolute paths,
  `..` escapes, and symlinks resolving outside the fold are rejected. The file
  must exist and be a regular file.
- `monitoring.staleRunMinutes` is an optional positive integer;
  `monitoring.alerts` is an optional list of non-empty strings.

### Shared model policy

`model-policy.yaml` at the fold root defines the `modelPolicy: shared` default:

```yaml
apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: high
```

- `apiVersion` must be `policy/v1alpha1`; `kind` must be `ModelPolicy`;
  `shared.model` is a required non-empty string; `shared.effort` is an optional
  lowercase identifier (`policy.shared.effort` if invalid).
- When any bot uses `modelPolicy: shared`, the file is required
  (`fold.shared-model-missing` if absent). Bots with an explicit `modelPolicy`
  exception do not require it.
- Effective policy per bot: explicit `{ model, effort? }` wins with source
  `bot-exception`; `shared` resolves from `model-policy.yaml` with source
  `shared`; without a shared policy it reports `unresolved`. For each job,
  `effectiveEffort` is the job `effort` if set, otherwise the bot policy effort;
  `effortSource` is `job-exception`, `bot-exception`, `shared` or null.
- `POST /api/policy` accepts `{ "confirm": true, "model": "…", "effort": "…" | null }`;
  omitting `effort` preserves the existing `shared.effort`.

### Secrets scoping

Bots declare secret names in `runtime.secrets`; values never live in the fold.
Optional `secrets.yaml` at the fold root opts secret names into shared use:

```yaml
apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: org-token
    allowBots: [bot-a, bot-b]
```

- Per-bot secrets are the default: a secret name declared by one bot is scoped
  to that bot's source path and cannot be read by another bot.
- Two bots declaring the same non-shared secret name is an error
  (`secret.name-conflict`); add it to `secrets.yaml` `shared` with an explicit
  `allowBots` list or use distinct names.
- A bot declaring a shared name outside its allow list errors
  (`secret.not-allowed`); allow-list entries naming unknown bots error
  (`secret.unknown-bot`).
- Operator source files live outside the fold under the configured secrets
  directory using `<secretsDir>/bots/<bot>/<name>` for per-bot secrets and
  `<secretsDir>/shared/<name>` for shared secrets. Adapters copy them into
  runtime state as `0600` files inside `0700` directories, never on argv, and
  never copy them into backups/history/logs.

### MCP configuration

Optional `mcp.yaml` at the fold root defines default MCP servers inherited by
every bot (no implicit servers); per-bot overrides live in
`bots/<name>.yaml` under `mcp.servers`:

```yaml
# mcp.yaml
apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
  memory:
    command: uvx
    args: ["mcp-server-memory"]
    env:
      MEMORY_TOKEN:
        secret: provider-key
```

```yaml
# bots/examplebot.yaml (optional per-bot override/add/disable)
mcp:
  servers:
    filesystem:
      enabled: false
    docs:
      command: npx
      args: ["-y", "docs-mcp"]
      env:
        LOG_LEVEL:
          value: info
```

- Merge is deterministic: defaults are inherited; a same-name per-bot entry
  replaces the default; `enabled: false` disables a server (defaults or
  extras); per-bot-only names are added. `resolveMcpConfig(fold)` reports each
  bot's effective `servers` (with `source: "default" | "bot"`) and `disabled`
  list.
- Commands are shell-free `command` + `args` string arrays. `npx` and `uvx`
  are primary examples, and safe absolute or relative executable paths such as
  `/opt/tools/scrapling-mcp`, `./bin/local-mcp`, or `tools/mcp-server` are
  allowed. Commands cannot contain whitespace, shell metacharacters, `..` or
  `.` segments, or leading `-`; shell interpreters (`sh`, `bash`, `zsh`, `cmd`,
  ...) are rejected by basename. These commands execute **inside the bot's
  container at runtime**; `validate`, `plan`, and `apply` never execute MCP
  commands on the control plane.
- `env` values must explicitly be `{"secret": "<name>"}` or
  `{"value": "<string>"}`; bare strings and entries setting both are rejected.
  Secret refs must name a secret declared in that bot's `runtime.secrets`
  (`mcp.unknown-secret`); values/secret contents never enter specs, plan/apply
  JSON, history, logs, API or console output.
- Effective MCP config is stored in local adapter state and reported by
  `charterfold list`, `GET /api/fold`, and the console bot cards; plan emits an
  `update-mcp` action (with server/disabled names) when it changes or is
  removed, and `verify` reports `drift.mcp-config`.

### Job automation CRUD

Each scheduled job is an independent resource keyed by `(bot, job)`; jobs are
never addressed by list index, and a job key on one bot cannot mutate a
same-named job on another bot. The CLI and API provide list/create/read/update/
delete:

- Core `listJobs(fold, { bot? })`, `getJob(fold, bot, job)`,
  `previewJobMutation(fold, request)`, `createJob`, `updateJob`, `deleteJob`.
  Results include normalized automation fields (`schedule`, `prompt`,
  `timezone`, `agent`, `model`, `effort`, `runsIn`, `precheck`, `enabled`),
  `effectiveModel`/`modelSource`/`effectiveEffort`, and prompt SHA-256.
- Mutations accept a partial patch of those fields plus `promptContent`
  (new prompt file text) and support clearing optional fields with `null`.
  Unknown bots/jobs, duplicate creates, invalid cron/timezone/agent/model/
  effort/run-mode/precheck shapes, shell-shaped prechecks, unknown or escaping
  prompt paths, and cross-bot targets fail with `PlanError` before any write.
  Prompt paths stay confined to the fold; creating a prompt with
  `promptContent` only creates files inside the fold.
- Previews are read-only: `previewJobMutation` / `jobs … --preview` /
  `POST /api/job/preview` return `changed`, `changes`, `before`, `after`, a
  unified bot-spec `patch` when job fields change, a `promptPatch` when prompt
  content changes, and old/new SHA-256 hashes. Nothing is written and no backup
  or history entry is created until an explicit confirmed mutation.
- Confirmed mutations back up the old bot spec (and prompt file when its
  content changes) under `<stateRoot>/fold-backups/<timestamp>/...` (`0600`
  files in `0700` dirs), write atomically with mode preservation, and append an
  `edit-job` entry to `history.jsonl` containing bot/job/`jobAction`/`changes`/
  backup paths and hashes only — never prompt contents or secret values.
  No-op updates return `changed: false` without backups or history.
- Desired-state CRUD does not touch the runtime directly: the next `plan`
  emits only the affected per-job actions (`create-job`, `update-job`,
  `remove-job`, or `write-job-prompt`) and never forces bot create/update or
  container recreation for a job-only change. Deleting a bot emits `remove-bot`
  and covers its jobs; job prompt files are left untouched by job delete.
  Adapters (#8/#9) consume the same per-job actions for runtime pushes.

CLI:

```
charterfold jobs list [fold] [--bot <name>] [--json]
charterfold jobs get  [fold] --bot <name> --job <name> [--json]
charterfold jobs create|update|delete [fold] --bot <name> --job <name> ... [--preview] [--confirm] [--state <dir>] [--json]
```

`create` requires `--schedule` and `--prompt` (and optionally `--content` /
`--content-file`, `--timezone`, `--agent`, `--model`, `--effort`, `--runs-in`,
`--precheck-command`, repeatable `--precheck-arg`, `--precheck-timeout`,
`--enabled`). `update` accepts the same field flags plus `--clear-timezone`,
`--clear-agent`, `--clear-model`, `--clear-effort` and `--clear-precheck`.
Mutating subcommands print the preview and exit `2` unless `--confirm` is
given; `--confirm` also requires `--state` for backups/history. `--preview`
prints the read-only preview.

HTTP API (JSON bodies; mutating routes require `{"confirm": true}`):

```
GET  /api/jobs?bot=<name>           -> { ok, jobs, summary: { total, bots } }
GET  /api/job?bot=<name>&job=<name> -> { ok, job }
POST /api/job/preview               -> { action: create|update|delete, bot, job, ...fields, promptContent? } (read-only)
POST /api/job/create                -> requires confirm + bot/job/schedule/prompt + optional fields/promptContent
POST /api/job/update                -> requires confirm + bot/job + at least one field or promptContent
POST /api/job/delete                -> requires confirm + bot/job
```

All responses derive from core and never contain secret values; unknown
bots/jobs, duplicates, cross-bot mutations, malformed fields and escaping
prompt paths return `400` with the validation message.

### Agent config rendering

`renderAgentConfig(profile, { model, mcp })` in `@charterfold/core` is pure and
deterministic: it renders a bot's effective model policy and effective MCP
configuration into a JSON agent config document, with canonical server/env
ordering and identical bytes for identical inputs. Two named profiles ship:

- `opencode` (default) — an `opencode.json`-style document with a `model` and an
  `mcp` map whose entries have `type: "local"`, `command` as a
  `[command, ...args]` array, `enabled: true`, and an `environment` map.
- `generic` — a neutral document with `model` and `mcpServers` entries carrying
  `command`, `args` and `env`.

Secret environment entries render as `{secret:<name>}` placeholders only; they
never contain secret values. `{value: ...}` entries render as literal non-secret
config. Effective model precedence is bot exception over shared policy.

Fictional `opencode`-style example:

```yaml
# mcp.yaml
apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  scraper:
    command: /opt/tools/scrapling-mcp
    args: ["--stdio"]
    env:
      SCRAPER_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "provider/example-model",
  "mcp": {
    "scraper": {
      "type": "local",
      "command": ["/opt/tools/scrapling-mcp", "--stdio"],
      "enabled": true,
      "environment": {
        "LOG_LEVEL": "info",
        "SCRAPER_TOKEN": "{secret:provider-key}"
      }
    }
  }
}
```

The `generic` profile renders the same input as:

```json
{
  "model": "provider/example-model",
  "mcpServers": {
    "scraper": {
      "command": "/opt/tools/scrapling-mcp",
      "args": ["--stdio"],
      "env": {
        "LOG_LEVEL": "info",
        "SCRAPER_TOKEN": "{secret:provider-key}"
      }
    }
  }
}
```

The local adapter writes this document to `bots/<name>/agent-config.json`
(mode `0600`) and tracks `{ profile, sha256 }` in `state.json`. Plan emits an
`update-agent-config` action (`profile`, `mode`, `sha256`, `model`, `servers`,
`disabled`) when the document is missing or changes (model or MCP drift);
`verify` reports `drift.agent-config`. Apply verifies the plan's hash, backs up
the old state/file, and updates an existing file **in place** with
`writeFileInPlace` — truncate/write through the same inode (no rename) so
single-file bind mounts keep the container's open handle — while preserving the
file mode and backing up previous content under `backups/<bot>/<stamp>/`
(mode `0600`). Missing files, symlinks and directories are refused by the
in-place helper rather than created or replaced. `charterfold list`,
`GET /api/fold` and the console expose redacted `agentConfig` metadata
(`profile`, `sha256`, `model`, `modelSource`, `servers`, `disabled`,
`secretEnv` names only) — never secret values.

### Runtime provisioning fields

Optional fields under `runtime` describe a production container deployment
without executing anything during `validate`/`plan`. Live adapters (#8/#9) will
consume them; the local reference adapter ignores them with the warning
`runtime.local-ignored`.

- `runtime.image`: recipe name shorthand or
  `{ recipe: <name>, override?: { base?: <image-ref>, tools?: [<profile>...] } }`.
  Recipes are pinned runtime/toolchain definitions; `override.base` replaces the
  recipe's image reference and `override.tools` replaces its tool-profile list.
- `runtime.container`: optional container policy — `name`, `hostname`,
  `instanceId`, non-root `user`, `restart` (`no`/`always`/`on-failure`/
  `unless-stopped`), `shmSize`, `memoryMax`, `memorySwapMax` (sizes such as
  `1gb`/`512mb`/`0`), shell-free `command`/`args` (shell interpreters rejected).
- `runtime.ports`: list of `{ bind?, publish, target, protocol? }` with
  integers 1–65535, protocol `tcp`/`udp`, duplicate host-binding checks, and
  host/container parity required for `adapter: orca` (`runtime.port.parity`).
- `runtime.volumes`: list of `{ type?: "bind"|"volume", source, target, readOnly? }`
  with absolute container targets, no `..` segments, duplicate-target checks,
  absolute host paths for bind mounts, and safe identifiers for named volumes.
- `runtime.env`: non-secret environment mapping with safe env keys and string
  values without NUL; secrets belong in `secretBindings`, not here.
- Unknown fields under these mappings produce `runtime.unknown-field`; malformed
  entries produce stable `runtime.*` findings.

### Secret injection bindings

`runtime.secretBindings` maps declared `runtime.secrets` names onto runtime
credentials without ever carrying values. Each entry has:

- `secret`: a declared secret name (per-bot or explicitly shared);
- `targetDir`: absolute container directory, no `..` segments;
- `fileName`: safe filename without slashes; destination paths must not collide;
- `readOnly`: must be `true` (default `true`; `false` is rejected);
- `consumer`: one of
  - `env-at-startup` with `envName` (read once into process environment by the
    entrypoint; must not collide with another binding or `runtime.env`);
  - `wrapper` with optional `wrapperKind` (`gh`, `git`, `gh-git`, default
    `gh-git`) for on-demand CLI/git credential helpers;
  - `ssh-deploy-key` with `knownHostsSecret` naming another declared secret.

Only one binding per secret is allowed. Unknown secret refs, duplicate
destinations, wrong consumer fields, and undeclared/self-referential known-hosts
secrets produce stable `runtime.secret-binding.*` findings. Generic secret-free
wrapper/entrypoint templates live in `templates/runtime/`. Secret values are
never placed in specs, plan/apply JSON, history, logs, errors, API or console;
`charterfold secrets` and `/api/secrets` include the binding metadata alongside
fingerprints only.

### Runtime image recipes and toolchains

Pinned bot runtime base recipes and thin per-bot derivations live under
`templates/runtime/` and are distinct from the workload templates in
[#12](https://github.com/charterfold/charterfold/issues/12):

- `recipe.yaml` (`runtime/v1alpha1` / `RuntimeRecipe`) pins the Node base
  image/version, checksummed runtime release URLs/SHA-256 per architecture,
  pinned agent CLI and GitHub CLI versions/checksums, non-root `node` user,
  entrypoint, declared volumes, and optional tool profiles.
- `Dockerfile.base` builds the generic runtime base: checksum-verified runtime
  release, pinned Node and agent CLI, common CLI tools, `procps`, generic
  secret-free wrappers/entrypoint, declared volumes and non-root `node` user.
  Optional capabilities are opt-in tool profiles: `github-cli` (pinned GitHub
  CLI + secret-free wrapper), `git`, `node` (with `node@<major>` version
  selection), `curl`, `playwright-cli`, `document-tools`, `python-tools`, and
  `skills`. A bot
  without `github-cli` gets no `gh`. Browser libraries are not a built-in
  capability; scraping is provided by an MCP preset such as `scrapling`. Sample
  pins and `example.invalid` URLs are fictional placeholders to replace with
  the operator's verified release pins.
- `Dockerfile.bot` is a thin per-bot derivation that copies only the credential
  wrappers and entrypoint on top of an already-built base image; it installs
  nothing and embeds no credentials.
- Optional tool profiles (`github-cli`, `git`, `node`, `curl`,
  `playwright-cli`, `document-tools`, `python-tools`, `skills`) are selected at
  base build time
  with
  `TOOL_PROFILES` (or mapped from `runtime.image.override.tools`) without
  duplicating the base image. `skills` creates a mountpoint for read-only
  mounted skills.
- Custom capabilities live in optional fold-root `capabilities.yaml`
  (`capabilities/v1alpha1` / `CapabilityCatalog`): each entry has a lowercase
  name, optional description, and declarative `install` package lists (`apt`,
  `npm`, `pip`) with safe package specifiers only (no shell). Fold validation
  rejects duplicate/builtin-colliding names and unknown
  `runtime.image.override.tools` references (`runtime.image.unknown-tool`).
  `GET /api/capabilities` lists built-in and custom capabilities;
  confirm-gated `POST /api/capabilities` (and MCP
  `charterfold_capabilities_list` / `charterfold_capabilities_save`) saves the
  custom catalog through `saveCapabilityCatalog`, which backs up the old
  `capabilities.yaml` under `<stateRoot>/fold-backups/` and records a
  hash-only `edit-capabilities` history entry. The console loads the catalog
  from the API and offers add/remove controls in the new-bot dialog.
- `entrypoint.sh` loads env-at-startup secret files listed in a path-only
  manifest (`ENV_NAME=/run/secrets/file`, default
  `CHARTERFOLD_SECRET_ENV_MANIFEST=/run/charterfold/env-at-startup.list`) into
  the environment, sets optional `GIT_SSH_COMMAND` from
  `CHARTERFOLD_SSH_KEY_FILE`, and execs the runtime command. `gh-wrapper.sh`
  and `git-credential-helper.sh` read per-bot `0600` token files named by
  `CHARTERFOLD_GH_TOKEN_FILE`/`CHARTERFOLD_GIT_TOKEN_FILE` on demand and never
  echo or embed values.
- `recipe.yaml` maps to `runtime.image.recipe`; `runtime.image.override.base`
  replaces the base image reference and `override.tools` selects tool profiles.
  `runtime.secretBindings` (#24) supplies mount destinations, the env manifest,
  wrapper env vars and deploy-key paths; live adapters (#8/#9) materialize the
  images/containers, while this repository ships recipes and templates only.
- `npm run check:templates` (run in CI) is the deterministic validation: it
  parses the recipe, verifies pins/checksums/profiles, checks both Dockerfiles
  (including that the per-bot derivation stays thin), runs `sh -n` over shell
  templates, dry-runs profiles, validates pinned Python requirements, rejects
  non-placeholder URLs, and exercises the entrypoint manifest without printing
  values.

### Orca runtime adapter

`OrcaAdapter` (`packages/core/src/orca.ts`, id `orca`) implements live Orca
transport through an injected `CommandRunner`; tests use fake runners only and
never touch a live host or real bot inventory. The supported live CLI shape is
the `orca-ide` container CLI observed at Orca `1.4.293`:

- `orca-ide bot list --json` → `result.bots[]` with `id`, `name`, `agent`, and
  `chats.home`
- `orca-ide automations list --json` → `result.automations[]` with `id`, `name`,
  inline `prompt` text, `precheck`, `agentId`, `rrule`, `timezone`, `enabled`,
  and nested `bot.runsIn`, `bot.agentSetup.launch.model`,
  `bot.agentSetup.launch.options.effort` and `bot.botId`
- `orca-ide automations show <id> --json` and
  `orca-ide automations edit <id> [--prompt <text>] [--trigger <schedule>] … --json`
- `orca-ide automations create --bot <alias> --name <name> --trigger <schedule> --prompt <text> … --json`
- `orca-ide automations remove <id> --json`
- `orca-ide agent models --agent <agent> --json` → `result.models[].id`

- **Inspect (read-only)**: lists candidates with `docker ps` (explicit
  `charterfold.bot`/`charterfold.bots` labels, `com.docker.compose.service=orca`,
  or an explicit container list option), then reads `docker inspect` for
  container identity, running state, `Config.User` and bind mounts. Inside each
  container it runs `docker exec -u <Config.User> <container> orca-ide bot list --json`,
  `automations list --json` and `agent models --agent <agent> --json`. The
  charter is read from `<orca-home>/bots/<bot>/SOUL.md`; avatar presence comes
  from `bot.json`; home-chat presence comes from `bot.chats.home`. Automation
  `rrule` values are 5-field cron or RRULE (normalized to cron when
  representable), job prompts are inline automation text hashed into synthetic
  fold prompt paths, and `runsIn` `new`/`chat` maps to `new`/`existing`.
  Container isolation (`ok`/`multi-bot`), alias, prompt hashes, automation
  IDs/fields, agent-config hash/model and normalized MCP config are captured.
  Secret values are never read or returned: when a container bind-mounts a
  secret directory at `/run/secrets` or a custom direct child of `/run` named
  `<name>-secrets` (for example `/run/example-secrets`), inspection enumerates
  regular files with valid secret names from the host-side mount source(s),
  merges deterministically, and records only `{ name, sha256 }` fingerprints in
  `bot.secrets` (no secret path is passed to docker commands). Unrelated mounts
  under `/run` that do not match are ignored. Inspection also probes installed CLI tool profiles
  (`gh`/`github-cli`, `git`, `node@<major>`, `curl`, `playwright-cli`,
  `document-tools`, `python-tools`, `skills`) and exposes the detected list as
  `bot.provisioning.image` (`recipe: "orca-runtime"`, `override.tools`) so
  adoption can map runtime capabilities and secret names into the fold while
  Orca secret injection remains deployment-managed. The `agent models` response also
  populates `snapshot.modelCatalogInfo` with sanitized model entries
  (`id`, optional `label`, `efforts: [{ value, label? }]`, `defaultEffort`,
  `isDefault`), `source: "orca"`, `fetchedAt`, and `error: null`; when the
  catalog command fails the snapshot keeps `models: []` with a clear `error`
  string instead of throwing, and `signals()` carries the same sanitized info.
  When a container is stopped, bot names fall back to labels or the host-side
  `<orca-home>/bots` directory.
- **Container provisioning** ([#70](https://github.com/charterfold/charterfold/issues/70)):
  for a missing Orca bot or a bot whose declared `runtime` fields differ from
  live/recorded state, `buildOrcaRuntime` (`packages/core/src/orca-runtime.ts`)
  deterministically renders the host tree, thin per-bot image context, Compose
  file, path-only env manifest and rendered `agent-config.json`. Apply is
  confirm-gated by the normal plan/apply flow and uses the injected
  `CommandRunner` only: it creates bind-mount source directories from declared
  `runtime.volumes` (plus a default managed Orca-home directory), seeds
  single-file mounts such as `opencode.json` only when absent (never clobbering
  existing content or bot-owned `MEMORY.md`), rejects symlink/system-path
  escapes and path escapes from the adapter state root, builds the optional
  tool-profile base derivation and then the thin `Dockerfile.bot`-style per-bot
  image (`charterfold/<bot>-runtime:<hash>`), and starts the dedicated
  container with declared name/hostname/`INSTANCE_ID`/user/restart/sizes/
  command, port parity, user volumes, non-secret env, read-only secret mounts
  and `charterfold.bot`/`charterfold.bots`/`charterfold.adapter` labels.
  `runtime.secretBindings` are materialized as readonly per-file mounts from
  `0600` copies in `0700` state dirs plus the env manifest and
  `CHARTERFOLD_GH_TOKEN_FILE`/`CHARTERFOLD_GIT_TOKEN_FILE`/
  `CHARTERFOLD_SSH_KEY_FILE`/`CHARTERFOLD_SSH_KNOWN_HOSTS_FILE` env wiring;
  secret values never appear in Dockerfiles, Compose, argv, build args, logs,
  backups, history, API responses or errors. Provisioning writes are
  transactional: on build/start failure newly created host paths are rolled
  back, a half-created container is removed, old Compose/config is restored on
  update failure, and the error names the relative path/step (`image/Dockerfile`,
  `compose.yaml`, `secrets/<name>`) with host paths and secret values scrubbed,
  leaving a retryable state. Stale plans are refused via the `composeSha256`
  check before mutation, and changing `runtime.container.name` on an existing
  managed container fails with an actionable error instead of pretending
  success. A container that exists before the owner creates the Orca bot card
  is reported with `botExists: false`; plan/apply treat the runtime as
  provisioned, report only the remaining owner actions and wait for the bot
  card before syncing prompts/jobs/skills.
- **Plan** reuses `planFold` with Orca live state: bot/runtime metadata, per-job
  `create-job`/`update-job`/`remove-job` (enriched with expected `automationId`,
  including prompt-update actions), prompt sync, agent-config updates, and
  shared/exception model propagation to the agent config and every automation.
  Secret file actions are filtered out because Orca mounts the deployment's
  secret files read-only as part of container provisioning. `update-agent-config`
  is emitted only when the live agent default model or normalized MCP servers
  differ from desired, so extra keys in `opencode.json` (permissions, unknown
  fields) do not cause endless drift. Missing bots emit `create-bot`, a
  deterministic `update-container` (`mode: "create"`, `changes`,
  `composeSha256`) plus explicit pending owner actions
  (`owner-action`: accept/create the bot card, `pair-environment`, home-chat
  initialization, avatar); existing bots missing avatar/home-chat emit
  owner-action pending entries. Declared runtime drift (image, container
  policy, ports, volumes/mounts, env, secret bindings/rotation, Compose) emits
  `update-container` (`mode: "update"`) and `drift.container-config` instead
  of a silent no-op; owner-overridden automations and asset mismatches surface
  in `verify` drift. Plan is read-only.
- **Apply** validates the effective bot/job models against the container model
  catalog first, then re-reads automations before each create/update/remove.
  Duplicate names, missing targets, automation ID churn (expected ID differs
  from live), and owner-overridden automations are refused with `PlanError`.
  Automation edits use `orca-ide automations edit <id>` with `--prompt` (inline
  text), `--trigger`, `--timezone`, `--runs-in new|chat`, `--agent`, `--model`,
  `--effort`, `--enabled`/`--disabled`, `--precheck <command>` (or
  `--precheck ""` to clear) and `--precheck-timeout`; the CLI accepts only a
  single precheck command string, so non-empty precheck `args` fail with a
  clear unsupported error instead of shell-splitting. Creates use
  `automations create --bot <alias> --name <job> --trigger <schedule>
  --prompt <text>` and removes use `automations remove <id> --json`.
  `SOUL.md` is written in place inside the RW Orca-home mount through
  `docker exec -i -u <user> <container> tee <path>`. `opencode.json` is a
  single-file read-only bind mount in the runtime, so the adapter writes the
  host-side mount source **in place** with `writeFileInPlace` (same inode and
  mode), merging only the owned `model` and normalized MCP entries into the
  existing JSON: unknown top-level keys, permissions and the existing
  `mcp.servers`/flat layout are preserved. Old content is backed up under
  `<stateRoot>/backups/<bot>/<timestamp>/` (`0600`/`0700`); `MEMORY.md`
  (bot-owned) is never overwritten and history entries contain hashes only —
  no secrets or prompt contents. Owner-only actions (bot card/UI creation,
  pairing the container as an Orca environment, avatar, home-chat
  initialization) are reported as pending/external in plan actions and
  `ownerActions` in apply results, never faked, and pairing links/codes are
  never printed. After the owner creates the bot card in Orca, existing apply
  reconciles SOUL, agent config, skills and jobs as before. Bot removal
  deletes the bot's dedicated single-bot container via `docker rm -f
  <container>` (and its local state directory); multi-bot/shared containers are
  refused with an actionable error so sibling bots are never affected.
  `runtimeRemovalInfo(bot)` / `removeBotRuntime(bot)` expose the same contract
  for `removeBot`. Apply appends `history.jsonl` audit entries and returns
  backups/changed bots.
- **Restart**: `OrcaAdapter.restartInfo(bot)` inspects live containers and
  returns `{ bot, adapter, supported, container?, running?, reason? }`
  (`supported: false` with a clear reason when the container is stopped,
  missing, or inspection fails). `OrcaAdapter.restartBot(bot)` requires a
  supported running container and runs `docker restart <container>` through the
  injected command runner, then appends a secret-free `restart-container`
  history entry (`actor`, `timestamp`, `bot`, `container`, `outcome`). It never
  changes desired state, reads secret values, or exposes raw paths/stacks.
- **Drift**: `verify` reports normal plan drift plus
  `drift.container-config` (declared runtime image/container/ports/volumes/
  env/secret/Compose drift), `drift.container-not-running`,
  `drift.isolation` (multi-bot container), `drift.bot-alias`,
  `drift.model-not-in-catalog`, and `drift.owner-overridden`.
- **CLI**: `plan`/`apply`/`status`/`watch` infer `orca` when the fold's bots use
  `spec.runtime.adapter: orca` (or accept `--adapter orca`); `--state` supplies
  the local history/backups/state root and `--secrets-dir` supplies per-bot/
  shared `0600` secret sources for read-only container mounts. `secrets`
  remains deployment-managed for Orca. `signals()` derives per-bot watch signals from live inspection
  (liveness, container running/isolation/mounts, owner artifacts, automations
  with IDs/enabled/owner-override, agent-config model, model catalog) and merges
  optional `<state>/signals.json` fixture overrides on top; values are sanitized
  to known fields/statuses only, never secret values or prompt content.
  Inspection/provider failures degrade to `watch.signal-error` warnings instead
  of crashing or blocking.

#### Orca runtime updates

A configured **runtime root** (`--runtime-root` / `CHARTERFOLD_RUNTIME_ROOT` on
the server, CLI and MCP) enables native Orca server version updates without
host SSH. The root holds `manifest.json` and the Docker build/recreate inputs;
every relative path in the manifest is confined to the root (absolute paths,
`..` segments and symlink escapes are rejected, and runtime updates are
unavailable until they are fixed). Manifest shape:

```json
{
  "schemaVersion": 1,
  "lastAppliedVersion": "1.4.329",
  "release": {
    "repo": "stablyai/orca",
    "tagPrefix": "v",
    "asset": "orca-server-linux-x64.tar.gz",
    "checksumsAsset": "orca-server-sha256sums.txt"
  },
  "base": {
    "image": "example/orca-server",
    "context": "base",
    "dockerfile": "Dockerfile",
    "tarball": "orca-server-linux-x64.tar.gz",
    "versionArg": "ORCA_VERSION"
  },
  "bots": [
    {
      "name": "examplebot",
      "image": "example/orca-server-examplebot",
      "context": "bots/examplebot/image",
      "dockerfile": "examplebot-Dockerfile",
      "composeFile": "bots/examplebot/docker-compose.yaml",
      "composeService": "orca",
      "container": "examplebot-orca",
      "baseArg": "BASE_IMAGE",
      "versionArg": "ORCA_VERSION",
      "agent": "opencode"
    }
  ],
  "verify": { "timeoutMs": 60000, "pollIntervalMs": 2000 }
}
```

`base.dockerfile` and `base.tarball` are relative to `base.context`;
`bots[].dockerfile` is relative to `bots[].context`, while
`bots[].composeFile` is relative to the runtime root. `release` defaults to the official
`stablyai/orca` GitHub release assets; tests inject a fake `fetch`. The
derived bot Dockerfile is built with `--build-arg <baseArg>=<baseImage>:<target>`
and `--build-arg <versionArg>=<target>`; each container is recreated through
`docker compose -f <composeFile> up -d --no-build --force-recreate
<composeService>` with `ORCA_VERSION`, `ORCA_IMAGE` and `ORCA_BASE_IMAGE` in
the environment so the compose file resolves the target image tag.

- **Status/preview** (`getOrcaRuntimeStatus` / `previewOrcaRuntimeUpdate`) are
  read-only. They return `supported: false` with a clear reason when the
  runtime root is unconfigured, its manifest is missing/invalid, or the active
  adapter is not `orca`, without breaking other endpoints or console views.
  Otherwise they report `latestVersion` (GitHub releases), `targetVersion`
  (explicit override or latest), `targetSource`, `lastAppliedVersion`,
  per-bot container `running` state, running image and `orca-ide --version`,
  configured effective model ids (shared/bot/job policies), update
  availability/drift and build-input warnings. Release lookup failures degrade
  to `releaseError` plus warnings while still reporting running versions.
- **Update** (`updateOrcaRuntime`) is confirm-gated and runs:
  1. validate the target version, manifest paths and build inputs, and inspect
     every bot container so each has a running previous version/image for
     rollback;
  2. download `orca-server-sha256sums.txt` and the release tarball, verify the
     SHA-256 before trusting it, back up the previous tarball as
     `<tarball>.previous` and atomically replace the tarball;
  3. build `<base.image>:<target>`, then each derived bot image with the base
     image build arg;
  4. recreate each bot container through its compose file with the target
     version, then verify the container reports the target `orca-ide --version`
     and its configured effective models resolve in the live `agent models`
     catalog, polling with a bounded timeout (`verify.timeoutMs` /
     `verify.pollIntervalMs`) so cold OpenCode catalogs after recreate do not
     produce false failures;
  5. update `manifest.lastAppliedVersion` and append one secret-free
     `update-orca-runtime` history entry (`runtimeUpdate: { fromVersion,
     toVersion, baseImage, bots: [{ name, container, image, from, to }] }`,
     never secret values).
  Any failure during download/checksum/build/recreate/verify rolls back
  containers already recreated (reverse order, compose with the previous
  `ORCA_VERSION`/`ORCA_IMAGE`), restores the previous tarball and manifest, and
  returns structured failure details (`error.step`, optional `bot`/`models`,
  message, `rollback: { attempted, succeeded, restoredBots, failedBots,
  tarballRestored, manifestRestored, errors }`). Failures before any host
  mutation report `rollback.attempted: false`. No command runs on the host from
  tests; injectable runner/fetch fixtures cover success, checksum mismatch,
  build failure, recreate failure, model-readiness timeout and rollback.

Surfaces: `GET /api/orca-runtime[?target=]`, `POST /api/orca-runtime/preview`
(read-only), `POST /api/orca-runtime/update` (`{"confirm": true,
"targetVersion"?}`); CLI `charterfold runtime status|preview|update` (`update`
requires `--confirm`, plus `--runtime-root`, `--target-version`, `--state`);
MCP read-only `charterfold_orca_runtime_status`,
`charterfold_orca_runtime_preview` and opt-in confirm-gated
`charterfold_orca_runtime_update`; console Fold-view runtime card, confirm
modal with target version/base/source/bot list/rollback note, updating
progress, failure+rollback outcome with Retry/Cancel, and success states.

### Docker/SSH runtime adapter

`DockerAdapter` (`packages/core/src/docker.ts`, ids `docker` and `ssh`) uses the
**generated per-bot runtime directory + Compose over SSH** transport:

- Local state/runtime root contains `bots/<name>/state.json`,
  `bots/<name>/files/<prompt>`, `bots/<name>/secrets/<name>` (`0600` files in
  `0700` dirs), `bots/<name>/agent-config.json` (rendered in place with
  `writeFileInPlace` on every update, backing up old content), `bots/<name>/
  compose.yaml`, `bots/<name>/env-at-startup.list` (path-only manifest),
  `backups/<name>/<timestamp>/` (state/prompt/compose/agent-config backups;
  secrets never copied), and `history.jsonl`.
- Compose materializes the runtime schema: resolved image reference (recipe
  map/`override.base`), non-root container policy (`name`, `hostname`,
  `instanceId` -> `INSTANCE_ID`, `user`, `restart`, `shmSize`/`memoryMax`/
  `memorySwapMax`, shell-free `command`/`args`), ports with bind/parity,
  user volumes/read-only flags, non-secret `env`, a read-only mount for the
  rendered agent config and prompt files, and per-binding read-only secret
  mounts. Secret bindings populate the env manifest (`env-at-startup`),
  `CHARTERFOLD_GH_TOKEN_FILE`/`CHARTERFOLD_GIT_TOKEN_FILE` (`wrapper`), or
  `CHARTERFOLD_SSH_KEY_FILE`/`CHARTERFOLD_SSH_KNOWN_HOSTS_FILE`
  (`ssh-deploy-key`). Compose, manifest, logs and argv never contain secret
  values.
- Restart for deployed container bots: `restartInfo(bot)` validates local
  state, runner availability, placement, and `runtimeSpec.container.name`;
  `restartBot(bot)` runs `ssh <target> docker restart <container>` via the
  injected runner and appends secret-free `restart-container` history.
  Generated-dir-only mode without a runner reports unsupported.
- Plan emits deterministic `create-bot`/`update-bot`/per-job/prompt/secret/MCP/
  agent-config actions plus `update-container` (`mode`, `changes`, Compose
  hash) when image/container/ports/volumes/env/secretBindings or the Compose
  file change; drift reports `drift.container-config`. Apply is explicit,
  idempotent, stale-plan checked, backs up first, and reports backups. With an
  injected `CommandRunner` (CLI uses `LocalCommandRunner`), apply syncs the
  generated bot directory with `rsync -a --delete --inplace` and runs
  `ssh <placement-host> docker compose -f <remoteRoot>/<bot>/compose.yaml up
  -d --remove-orphans` (remove-bot runs `down` and removes only managed remote
  files). Without a runner the adapter is generated-dir-only. Remote runtime
  root defaults to `/var/lib/charterfold/bots`
  (`CHARTERFOLD_REMOTE_RUNTIME_ROOT` override); bots need `runtime.placement:
  host:<ssh-target>` when a runner is used.
- CLI `plan`/`apply`/`status`/`watch` infer `docker`/`ssh` from
  `spec.runtime.adapter` when `--adapter` is omitted; `--state` supplies the
  state/runtime root. Tests use fake runners and temp fixtures only, never live
  hosts. `signals()` reads an optional `<state>/signals.json` fixture sanitized
  to known fields (contract extended in #27). Adoption/import of existing
  deployments is handled by #28 without destructive replacement.

Fictional compose excerpt:

```yaml
services:
  examplebot:
    image: example/runtime-base:1.2.3
    container_name: examplebot-runtime
    hostname: examplebot-runtime
    user: node
    restart: unless-stopped
    shm_size: 1gb
    mem_limit: 16g
    memswap_limit: "0"
    ports:
      - "192.0.2.10:6700:6700/tcp"
    volumes:
      - "/srv/examplebot/data/orca-home:/home/node/.orca"
      - "./agent-config.json:/home/node/.config/opencode/opencode.json:ro"
      - "./secrets/provider-key:/run/secrets/provider_api_key:ro"
      - "./secrets/github-token:/run/secrets/github_token:ro"
    environment:
      TZ: Etc/UTC
      CHARTERFOLD_SECRET_ENV_MANIFEST: /run/charterfold/env-at-startup.list
      CHARTERFOLD_GH_TOKEN_FILE: /run/secrets/github_token
      CHARTERFOLD_GIT_TOKEN_FILE: /run/secrets/github_token
```

### Adoption / import

`previewAdoption` / `previewAdoptionFromAdapter` and `adoptSnapshot` /
`adoptFromAdapter` (`packages/core/src/adopt.ts`) turn an adapter runtime
snapshot plus prompt contents read through `adapter.readPrompt` into a proposed
fold or a safe write:

- **Read-only preview** derives proposed files (`model-policy.yaml`,
  `bots/<name>.yaml`, prompt files) from the snapshot: adapter/placement/bot
  alias, image/container/ports/volumes/env/secret bindings (when exposed as
  `bot.provisioning`), secret names and bindings (presence/status only, never
  values), effective MCP servers with secret refs by name, per-job fields and
  prompt paths, shared model policy and shared effort when the snapshot reports
  one, and prompt content hashes. Jobs whose model/effort match the adopted
  shared policy omit those per-job overrides so they inherit future shared
  changes (live Orca automation names with spaces/uppercase are kept as job
  labels). Secret values are never read or copied.
- The report includes per-bot details, owner-artifact presence
  (`botIdentity`/`avatar`/`homeChat`: present/pending/unknown), automation IDs
  and churn notes, unmappable fields (e.g. `metadata.repo`,
  `githubIdentity`, runtime provisioning when the snapshot lacks it), stable
  findings/conflicts (`adopt.*` codes, errors sorted before warnings),
  `requiresOverride`, file hashes/patches and summary counts. Findings cover
  duplicate bots/jobs, missing/invalid/escaping prompts, bot-owned `MEMORY.md`
  refusal, missing shared model, unknown MCP secret refs, invalid specs,
  existing differing files, owner-overridden automations, inferred prompt paths
  and preserved existing fold bots.
- **Writing** requires explicit confirmation (`confirm: true`; CLI `--confirm`
  or read-only `--preview`; API `POST {"confirm": true}`) and refuses when error
  findings exist or when `requiresOverride` is true unless `override: true` is
  passed. Differing existing fold files are backed up under
  `<stateRoot>/fold-backups/<timestamp>/<path>` (`0600` files in `0700` dirs,
  never under the fold) before atomic replacement preserving existing mode;
  new files use `0644`. Unknown/owner-owned files and bots absent from the
  snapshot are preserved (warning `adopt.preserved-existing-bot`); symlink/path
  escapes are refused; `MEMORY.md` is never written. Each non-empty write
  appends an `adopt` history entry with changed bots, written files and backup
  paths — no prompt contents or secrets. Re-adopting an unchanged snapshot
  writes nothing, creates no backups/history, and a `plan` immediately after
  adoption reports no destructive changes (no-op for an accurate snapshot).
  Adoption writes only fold desired state; it never mutates containers, data
  mounts or secrets (adapter apply remains explicit).

CLI and API:

```
charterfold adopt [fold] --state <dir> [--adapter <id>] [--secrets-dir <dir>]
                  [--shared-model <model>] [--shared-effort <id>] [--preview | --confirm] [--override] [--json]
# preview --json: { ok, preview: true, report }
# confirm --json: { ...result, ok: true, preview: false, report }

GET  /api/adopt   -> { ok: true, preview: true, report }
POST /api/adopt   -> requires {"confirm": true, "override"?: bool, "sharedModel"?: string}
                     -> { ...result, ok: true, preview: false }
```

The server API adopts from its configured/inferred adapter (`--adapter orca` for
live Orca adoption into an empty fold). **Live adoption verification runbook
(read-only on the runtime):**

1. Preview into a new empty fold:
   `charterfold adopt <fold> --adapter orca --state <state> --preview --json`.
   Confirm `report.ok`, zero errors, prompt `contentAvailable` for charters/jobs,
   and no unexpected conflicts.
2. Confirm import:
   `charterfold adopt <fold> --adapter orca --state <state> --confirm --json`.
   This writes only desired-state files into `<fold>` and backups/history under
   `<state>`; no container commands mutate.
3. Verify convergence:
   `charterfold validate <fold>` must be ok;
   `charterfold plan <fold> --adapter orca --state <state> --json` must contain
   only `no-op` actions; `verify`/status reports no drift findings.
4. If wrapping the command runner for the check, assert no invoked argv contains
   `tee`, `edit`, `create`, or `remove`. Do not run `apply` during verification;
   adoption must leave the runtime untouched.
Fictional preview excerpt:

```json
{
  "ok": true,
  "preview": true,
  "report": {
    "ok": true,
    "adapter": "orca",
    "bots": [
      {
        "name": "examplebot",
        "alias": "examplebot-folder",
        "ownerArtifacts": { "botIdentity": "present", "avatar": "pending", "homeChat": "present" },
        "automationIds": { "daily-review": "auto-1" },
        "secrets": [{ "name": "provider-key", "present": true, "bindings": [] }]
      }
    ],
    "files": [{ "path": "bots/examplebot.yaml", "kind": "bot", "changed": true, "patch": "@@ ..." }],
    "conflicts": [],
    "findings": [{ "code": "adopt.automation-id", "severity": "warning", "message": "..." }],
    "requiresOverride": false,
    "summary": { "bots": 1, "files": 3, "changedFiles": 3, "conflicts": 0, "errors": 0, "warnings": 2 }
  }
}
```

### New bot provisioning

`previewProvision` / `provisionBot` and `defaultCharterTemplate`
(`packages/core/src/provision.ts`, issue
[#50](https://github.com/charterfold/charterfold/issues/50)) provide a
review-before-write way to create a new isolated bot from the console, API, CLI
and MCP server:

- Inputs: bot name/metadata (optional repo, forge, gitHost, generic identity,
  legacy githubIdentity), `"shared"` or explicit model policy, charter content
  and confined prompt path (default `prompts/<name>/SOUL.md`), runtime
  provisioning fields (adapter, placement, image recipe/capabilities, container
  policy, ports with host/container parity, volumes, env), optional per-bot
  secrets with optional bindings (`env-at-startup`, `wrapper`, `ssh-deploy-key`),
  and optional per-bot `mcp.servers` selection with secret refs by name only.
  The default charter is workload-neutral; no GitHub keys or identities are
  seeded for a blank bot.
- Preview is pure/read-only: validates through `parseBotSpec`, rejects existing
  bots/specs/charter files, mixed adapters, `shared` without
  `model-policy.yaml`, duplicate or already-declared secret names, shared
  secret reuse for a new bot, missing `secretsDir` for values, and escaping
  paths/symlinks. It returns rendered spec/charter previews with hashes, planned
  secret source writes (names, relative paths, SHA-256 only) and warnings for
  declared-but-unstaged sources.
- Confirmed create is transactional: secret sources are written first
  (`0600` files in `0700` directories, atomic rename) without backing up secret
  values, then the spec/charter and `skills.yaml` grants (old `skills.yaml`
  backed up under `fold-backups/`), and the `provision` history entry with
  paths and SHA-256 fingerprints only is appended last. Any failure rolls back
  every file and directory created/modified so no partial bot, skill grant or
  history entry remains, and a failed provision can be retried with the same
  bot name. Secret/fold write failures throw `ProvisionError` naming the
  failing relative source/file and errno (never a secret value or host path)
  which the API returns as a `400` message the console displays. Preview emits
  a `provision.secret-dir-unwritable` warning when `<secretsDir>/bots/<bot>`
  cannot be created/written, before any fold state is written.
- Secret values are never echoed in preview/result/errors/history/console.
- New bots default in the console to their own container (`<name>-orca`),
  non-root `node` user, own persistent `~/.orca` data directory, private
  loopback/LAN reachability without public exposure, and per-bot key rows
  (model key env-at-startup, GitHub token wrapper). The console **New bot**
  dialog surfaces the AI provider as a top-level panel (after the template
  picker): model policy (shared or explicit exception), model/effort, and a
  write-only model credential for `OPENROUTER_API_KEY` that maps to the
  `<bot>-model-key` env-at-startup secret binding; the generic per-bot keys
  list shows only other keys. Applying the new bot to a
  runtime stays the existing explicit confirm-gated `apply`; owner-only Orca UI
  steps (bot card, home chat, avatar) and inventory/console registration remain
  owner actions. Shared-secret creation/rotation and job creation in the same
  step are non-goals.

### Remove bot

`previewRemoveBot` / `removeBot` (`packages/core/src/remove.ts`, issue
[#62](https://github.com/charterfold/charterfold/issues/62)) provide a
review-first, confirm-gated way to retire a bot from the fold, API, CLI, MCP
server and console:

- Preview is read-only and lists: fold files to remove (`bots/<bot>.yaml`, the
  declared charter and job prompt paths confined to the fold root, rejecting
  `..` escapes and symlinks), the `skills.yaml` update dropping all grants for
  the bot, files to back up, per-bot secret source files under
  `<secretsDir>/bots/<bot>/` (names/paths only, never values), and the live
  container/runtime that would be removed through the active adapter
  (`runtimeRemovalInfo` / `removeBotRuntime`). Two opt-out flags,
  `removeRuntime` and `removeSecrets`, default to `true`; preview reflects them.
- Confirmed removal deletes the live runtime first (local: runtime state dir;
  Docker/SSH: compose down + managed remote files; Orca: `docker rm -f` on the
  bot's dedicated container, refusing shared/multi-bot containers),
  then the per-bot secret source directory (shared `<secretsDir>/shared/` and
  other bots' sources stay untouched; secrets are never backed up), then the
  fold files and grants, pruning an empty `prompts/<bot>/` directory. Every
  affected fold file is backed up under `<stateRoot>/fold-backups/<stamp>/`;
  runtime-state backups (if any) stay under the adapter's `backups/`. History
  appends one `remove-bot` entry with `files`, `fileHashes` (paths + SHA-256),
  `skillGrants`, `removedSecrets` (relative source paths) and `runtimeRemoved`
  (`adapter`, optional `container`) — hashes/paths only, never secret values.
- Partial bots clean up without error (spec + charter with no jobs, missing
  prompt files, no `skills.yaml` grants, unapplied bots with no live runtime).
  `removeBot` returns `BotNotFoundError` (`404` from the API) for unknown bots.
  Preflight checks fold/secret-directory write access and blocks on a shared
  container before removing anything; keeping either runtime or secrets lets a
  later `plan`/`apply` emit the existing `remove-bot` action for a kept runtime.
  Re-provisioning the same name works after removal.
- Orca `apply` now deletes a dedicated single-bot container for `remove-bot`
  actions instead of treating removal as owner-only; shared containers are
  still refused with an actionable error.

Surfaces:

```
charterfold remove [fold] --bot <name> --preview|--confirm [--state <dir>] [--secrets-dir <dir>] [--keep-runtime] [--keep-secrets] [--json]
POST /api/bot/remove/preview -> { ok, preview: true, bot, files, removed, backupFiles, skillGrants, promptDir, secrets, runtime, summary }
POST /api/bot/remove         -> requires {"confirm": true, "bot": "...", "removeRuntime"?: bool, "removeSecrets"?: bool} -> { ok, preview: false, bot, timestamp, files, removed, backups, skillGrants, promptDir, secrets, runtime, summary }
MCP: charterfold_bot_remove_preview (read-only) / charterfold_bot_remove (confirm-gated, opt-in)
```

### Workload templates

`templates/workloads/<name>/` contains validated fold fragments and a
`template.yaml` (`workload/v1alpha1` / `WorkloadTemplate`) declaring the
workload defaults: bot name, optional repo/forge/gitHost/identity, runtime
capabilities, suggested per-bot MCP servers, secret suffix suggestions and the
charter path. They are workload-agnostic: `open-source-contributor` (GitHub,
`github-cli`), `forgejo-contributor` (Forgejo, git wrapper, no `gh`),
`daily-digest-emailer` (no repo/forge, `python-tools`), and
`generic-scheduled-bot` (blank neutral bot).

- `charterfold init <fold> --template <name> [--override] [--json]` validates
  the template, then copies its files without overwriting existing files
  (refuses collisions unless `--override`); unknown template names fail with
  the available list.
- The console **New bot** dialog lists templates from `GET /api/templates`,
  presets the draft (identity, capabilities, key rows, MCP servers, charter),
  and still shows the review/confirm diffs before anything is written.
- MCP exposes `charterfold_templates_list` (read-only).
- Templates never include secret values or private inventory data.

Surfaces:

```
charterfold init [fold] --template <name> [--override] [--json]
charterfold provision [fold] --name <bot> --preview|--confirm [--state <dir>] [--secrets-dir <dir>] [--forge <kind>] [--git-host <host>] [--identity <id>] [--mcp-file <path>] ... [--json]
GET  /api/templates          -> { ok, templates }
POST /api/provision/preview  -> { ok, preview: true, bot, files, secrets, findings, summary }
POST /api/provision          -> requires {"confirm": true} + same body -> { ok, created: true, bot, files, secrets, summary }
MCP: charterfold_templates_list, charterfold_provision_preview (read-only) / charterfold_provision_bot (confirm-gated, opt-in)
```

The console adds a top-level **Library** page for shared provisioning resources:

- **CLI tools** tab lists built-in runtime capability profiles and custom
  `capabilities.yaml` entries with install summary, usage counts, and add/edit/
  remove controls for custom tools (built-ins read-only).
- **MCP presets** tab manages `mcp.yaml` server presets: command/args, env
  secret placeholders (secret names only, never values), default enabled state,
  usage counts, and add/edit/duplicate/remove controls. Saving uses
  confirm-gated `GET/POST /api/mcp-presets` and `saveMcpPresets`, with
  `fold-backups/` backup and hash-only `edit-mcp` history. Secret references in
  presets display as “fill on bot” placeholders; values are supplied per bot.
- MCP exposes `charterfold_mcp_presets_list` and confirm-gated
  `charterfold_mcp_presets_save` alongside the capability catalog tools.

The console adds a **New bot** dialog from the fold view with template picker,
top-level AI provider panel (model policy, model/effort, write-only model
credential for `OPENROUTER_API_KEY`), optional forge/repo/identity fields,
charter, runtime/reachability/container fields, opt-in capability checkboxes,
other per-bot key rows, optional per-bot MCP server rows, and a review step
showing the spec/charter diffs and secret source plan before confirming.

### Bot config editing

`getBotConfig`, `previewBotConfigUpdate`, and `updateBotConfig` (console Edit
config, `GET /api/bot/config`, `POST /api/bot/config/preview`,
confirm-gated `POST /api/bot/config`, and MCP
`charterfold_bot_config_get` / `charterfold_bot_config_preview` /
`charterfold_bot_config_update`) edit an existing bot's desired state:

- Editable: metadata repo/forge/gitHost/identity, runtime adapter/placement/
  image capabilities (including `node@<major>`), model policy, per-bot MCP
  servers (inherit/disable/override), declared keys + bindings with optional
  write-only secret rotation values, and shared skill grants (updating
  `skills.yaml`).
- Preview validates through `parseBotSpec`, checks declared secret refs,
  returns unified diffs for `bots/<name>.yaml` and `skills.yaml`, hashes, and
  secret-source write plans with SHA-256 fingerprints only; stale
  `expectedSpecSha256` is rejected.
- Confirm backs up old fold files under `<stateRoot>/fold-backups/`, writes
  atomically preserving mode, writes rotated secret sources as `0600` files in
  `0700` dirs without backing up values, and appends hash-only `edit-config`
  history plus `edit-skills` when grants change. Rotating a key value requires
  the server to be configured with `--secrets-dir`; the console writes
  `<secretsDir>/bots/<bot>/<name>` only. For Orca deployments, map each bot's
  live secret directory (normally the `/run/secrets` bind-mount source) to that
  path so Edit config rotation updates the deployment's `0600` secret file;
  Orca plan/apply still filters secret actions and never copies values into
  backups or history. Capability toggles preserve an existing
  `runtime.image.recipe` and default to `orca-runtime` for Orca bots without a
  recipe.
- The console Edit config modal includes **AI provider** as the first section
  (model policy, model/effort, and the model credential with present/staged
  status; write-only rotate and add-credential modals plus a confirm-gated
  remove), followed by identity/runtime/capability/MCP/other-keys/skills
  sections, review diff step, add MCP override and add/rotate key modals,
  validation errors, unsaved-changes confirmation, loading/saving,
  error/success states, and applies only after explicit save (runtime apply
  stays explicit). The model credential is the per-bot secret whose
  env-at-startup binding targets `OPENROUTER_API_KEY`; it is not duplicated in
  the **Keys** section, which keeps other keys.
- The console bot detail panel (desktop and mobile) includes a confirm-gated
  **Restart container** action backed by `GET/POST /api/bot/restart`. It warns
  that running jobs and active sessions may be interrupted, desired state stays
  unchanged, and env-loaded keys reload from secret files. It shows a disabled
  state with explanation when the adapter has no container or the container is
  stopped/unknown, an in-progress state (`Restarting…`, controls disabled),
  success feedback with refreshed live state, and an error alert with
  Retry/Cancel. Restart is an explicit live action only: it never changes
  desired state or secrets, never auto-restarts after key rotation, and is
  recorded as secret-free `restart-container` history (`bot`, `container`,
  `outcome`).
- The Fold view shows an **Orca runtime** card when the Orca adapter is active,
  backed by `GET /api/orca-runtime`, `POST /api/orca-runtime/preview` and
  `POST /api/orca-runtime/update`, covering checking, up-to-date, update
  available, release-lookup unavailable, and runtime-root-unsupported
  (`supported: false`) states. **Review update** opens a confirm modal with an
  editable target version, base image/source, bots to rebuild/recreate and
  rollback note; confirming requires an explicit request and shows updating
  progress (download/checksum, base build, bot build/recreate, verification),
  then success with `update-orca-runtime` history or failure with the failing
  step/bot/model, rollback outcome and Retry/Cancel. Model-catalog readiness is
  verified after recreate with a bounded poll so cold OpenCode caches do not
  cause false success.
- The console bot detail Summary tab (desktop and mobile) ends with a
  **Danger zone** section and an outlined **Remove bot** action backed by
  `POST /api/bot/remove/preview` and `POST /api/bot/remove`. The confirm modal
  previews fold files to remove/back up (with SHA prefixes), skill grants to
  drop, backups, the live container/runtime, and per-bot secret source paths,
  with checked-by-default **Live container** and **Per-bot secret source files**
  checkboxes (`removeRuntime` / `removeSecrets`) that re-fetch the preview when
  toggled. It covers preview loading (skeleton + disabled options/confirm),
  preview error with Retry/Close, remove-failed alert with the server's error
  message verbatim plus Retry/Cancel, in-progress (`Removing…`, controls
  disabled), and a success banner on the refreshed fold; mobile uses a bottom
  sheet with the same options. Fold files are always backed up; secrets are
  deleted irreversibly and never backed up.

### Shared skills library

Optional fold-root `skills.yaml` (`skills/v1alpha1` / `SkillsLibrary`) and
`skills/` directories define shared skill bundles:

- Each entry has a lowercase `name`, optional `description`, optional confined
  `path` (default `skills/<name>`), and per-bot `grants` with `access` of
  `read-only` (default behavior) or explicit `read-write`. Skill directories
  must contain `SKILL.md`; symlink/path escapes and unknown grant bots are
  validation errors.
- Saving via `saveSkillsLibrary`, confirm-gated `POST /api/skills`, the
  Library Skills tab, or MCP `charterfold_skills_save` accepts optional `content`
  per skill and writes it to `SKILL.md` atomically; missing content scaffolds a
  starter `SKILL.md`. Older `skills.yaml` and `SKILL.md` files are backed up
  under `fold-backups/`, and hash-only `edit-skills` history records all changed
  files. Removing a skill from the library does not delete its files.
- Bots opt in through Library → Skills grants, the new-bot Shared skills panel,
  and the bot detail **Library access** tab. New-bot provisioning can apply
  skill grants atomically with bot creation. MCP exposes
  `charterfold_skills_list` / `charterfold_skills_save`.
- Plan/apply track `update-skills` actions (grant/access or skill-content hash
  changes) without forcing bot recreation for skill-only changes. Docker/SSH
  copies granted skills into the bot runtime directory and mounts each at
  `/home/node/.agents/skills/<skill>` read-only unless read-write is granted;
  Orca copies grants into the container and applies the same read-only rule.
  Verify reports skill drift from the same action stream.

### Fold loading

`loadFold(root)` discovers `bots/*.yaml` and `bots/*.yml` sorted by filename,
parses each spec and optional `model-policy.yaml`/`secrets.yaml`, resolves prompt
references, and returns deterministic findings. Validation reports **all** findings rather
than stopping at the first error. Finding codes are stable for tests and
`--json` consumers. A missing `bots/` directory is an error
(`fold.bots-missing`); an empty one is the warning `fold.no-bots`. Validation
errors leave a spec out of `bots`; prompt confinement errors leave the bot
loaded with a `null` resolved prompt path.

## CLI contract

The unscoped CLI is `charterfold` (package `packages/cli`), built on
`@charterfold/core`. It runs with Node directly from TypeScript source during
development; there is no build step for the CLI itself.

```
charterfold validate [fold] [--json]
charterfold list [fold] [--json]
charterfold plan  [fold] [--adapter local] --state <dir> [--secrets-dir <dir>] [--json]
charterfold apply [fold] [--adapter local] --state <dir> [--secrets-dir <dir>] [--json]
charterfold prompt diff [fold] --state <dir> [--bot <name>] [--json]
charterfold prompt rewrite [fold] --instruction <text> [--mode inspect|rewrite] [--bot <name> | --bots <a,b>] [--target charter|job|both] [--jobs <a,b>] [--model <id>] [--effort <id>] [--max-tokens <n>] [--stream] [--confirm --state <dir>] [--json]
charterfold prompt restore --state <dir> --bot <name> [--backup <path>] [--json]
charterfold jobs list|get|create|update|delete [fold] ... [--preview] [--confirm] [--state <dir>] [--json]
charterfold adopt [fold] --state <dir> [--adapter <id>] [--shared-model <model>] [--shared-effort <id>] [--preview|--confirm] [--override] [--json]
charterfold provision [fold] --name <bot> --state <dir> [--adapter <id>] [--secrets-dir <dir>] [--preview|--confirm] [--json]
charterfold remove [fold] --bot <name> --preview|--confirm [--state <dir>] [--adapter <id>] [--secrets-dir <dir>] [--keep-runtime] [--keep-secrets] [--json]
charterfold restart [fold] --bot <name> --confirm [--state <dir>] [--adapter <id>] [--json]
charterfold runtime status [fold] [--runtime-root <dir>] [--target-version <version>] [--state <dir>] [--json]
charterfold runtime preview [fold] [--runtime-root <dir>] [--target-version <version>] [--state <dir>] [--json]
charterfold runtime update [fold] --confirm [--runtime-root <dir>] [--target-version <version>] [--state <dir>] [--json]
charterfold init [fold] --template <name> [--override] [--json]
charterfold history --state <dir> [--json]
charterfold status [fold] --state <dir> [--now <iso>] [--json]
charterfold watch [fold] --state <dir> [--now <iso>] [--send-alerts] [--json]
charterfold secrets [fold] --state <dir> [--secrets-dir <dir>] [--json]
```

- `fold` defaults to `.`.
- Exit `0` on success (warnings allowed for `validate`/`status`/`watch`), `1`
  for validation or watch errors, `2` for usage, input, adapter or apply errors.
- `validate` human output prints one line per finding and a summary. `--json`
  prints `{ ok, fold, bots, findings, summary }` with no non-JSON noise on
  stdout, where `bots` is `[{ name, file, adapter, modelPolicy, charter, jobs }]`
  and `summary` is `{ bots, errors, warnings }`.
- `plan` is read-only: it inspects the selected adapter, then runs the pure
  `planFold(desired, snapshot)` engine. `--json` prints
  `{ ok, fold, adapter, actions, summary: { changes, noOps } }`. Human output
  prints one `ACTION` line per action; unchanged bots appear as `no-op`.
- `apply` runs the same plan and then applies it explicitly. `--json` prints
  `{ ok, fold, adapter, actions, applied, changedBots, backups, summary }`.
  Backups are taken before any mutation and reported as paths relative to the
  adapter state root. Each non-empty apply appends a `history.jsonl` entry.
- `list` prints each bot with adapter, placement, declared policy, effective
  model, `policySource` (`shared`, `bot-exception`, or `unresolved`), effective
  MCP servers/disabled names, redacted agent config metadata, and image recipe;
  `--json` includes `mcp`, `agentConfig` (`profile`, `sha256`, `model`,
  `modelSource`, `servers`, `disabled`, `secretEnv` names only), `runtime`
  (image/container/ports/volumes/env/secretBindings), and `jobs`
  (schedule/timezone/agent/enabled/runsIn/model/effort/precheck plus
  `effectiveModel` / `modelSource` / `effectiveEffort`) per bot and prints
  `{ ok, fold, bots, summary: { bots, unresolved } }`. Unresolved policy exits `1`.
- `prompt diff` compares desired prompt files with live runtime prompts and
  prints unified patches for changed or missing prompts; `--json` returns
  `{ ok, fold, adapter, diffs, summary: { total, same, changed, missingLive, missingDesired } }`.
- `prompt restore` restores a bot's `state.json` and prompt files from a backup
  under `backups/<bot>/` (latest by default; `--backup` takes a state-relative
  path), leaves secrets alone, and records a `restore` history entry.
- `remove` previews read-only (`--preview` or `--json` preview output with
  files, grants, `secrets`, `runtime`) and requires `--bot <name>` plus explicit
  `--confirm` (and `--state <dir>` for backups/history) to write. By default it
  removes the live runtime/container and per-bot secret source files along with
  fold state; `--keep-runtime` and `--keep-secrets` opt out of either (preview
  reflects the flags). Success prints `{ ok, preview: false, bot, timestamp,
  files, removed, backups, skillGrants, promptDir, secrets, runtime, summary }`
  and records one `remove-bot` history entry with hashes/paths only.
- `restart` requires both `--bot <name>` and explicit `--confirm` and restarts
  the bot's live container in place for container-backed adapters (Orca runs
  `docker restart <container>`; Docker/SSH runs `ssh <target> docker restart
  <container>` from state placement/runtimeSpec). Adapters without containers
  (local) fail clearly with exit `2`. Success records secret-free
  `restart-container` history; `--json` prints `{ ok, bot, adapter, container,
  restartedAt }`.
- `history` prints local apply/restore/edit entries (`timestamp`, `actor`,
  `action`, `changedBots`, `actions`, `backups`, and optional `bot`/`backup`/
  `model`/`target`/`job`/`declared`/`oldSha256`/`newSha256`/`jobAction`/
  `changes`/`promptOldSha256`/`promptNewSha256`/`files`/`fileHashes`/
  `skillGrants`/`removedSecrets`/`runtimeRemoved`/`container`/`outcome`/
  `runtimeUpdate`)
  as JSON or human lines. It includes `adopt`, `edit-job`,
  `restart-container`, `remove-bot` and `update-orca-runtime` entries and never
  includes secret values or prompt contents.
- `runtime status` and `runtime preview` are read-only (preview prints
  `{ ok, preview: true, supported, ready, targetVersion, base, bots,
  rollbackNote, warnings }`); `runtime update` requires `--confirm`, prints the
  update result (`{ ok, targetVersion, fromVersion, base, bots, steps,
  historyRecorded, manifestUpdated }`) and exits `1` with the structured failure
  (`error`, failed `steps`, `rollback`) when an update rolls back. `--runtime-root`
  or `CHARTERFOLD_RUNTIME_ROOT` supplies the manifest/build-context root;
  `--target-version` overrides latest GitHub release resolution.
- `status` runs the watch checks (liveness, model/key, run history, drift) and
  summarizes findings; `--json` prints
  `{ ok, fold, adapter, findings, summary: { bots, errors, warnings } }`.
  `--now <iso>` fixes the check clock for deterministic runs. Exit `1` when any
  error finding exists.
- `watch` runs the same checks and dispatches `monitoring.alerts` for error
  findings. Dry-run/log output is the default (`ALERT dry-run webhook:<name> ...`);
  `--send-alerts` sends webhook POSTs to `CHARTERFOLD_WEBHOOK_<NAME>` URLs (or
  `options.webhooks` in core) with a timeout, logging and swallowing sink
  failures. `--json` adds an `alerts` array and `summary.alerts`; sink failures
  never crash the command.
- `secrets` lists per-bot/shared secret metadata (name, scope, source/runtime
  presence, status `in-sync`/`rotate`/`missing-source`/`missing-runtime`/
  `unconfigured`/`orphan`, and SHA-256 fingerprints only) — never secret values.
  `--json` prints `{ ok, fold, adapter, secrets, summary }`; human output prints
  one `SECRET` line per row and a `SECRETS:` summary.
- `--adapter` defaults to `local`, except that `plan`/`apply`/`status`/`watch`
  infer `orca`, `docker`, or `ssh` when every bot uses that
  `spec.runtime.adapter`; `--state` (or `CHARTERFOLD_STATE_DIR`) is required for
  the selected adapter; `--secrets-dir` supplies source files for declared
  secret names. In v0 all bots in the fold must target the selected adapter.

## Adapter boundary

An adapter owns runtime-specific reads and writes. The core computes desired
state, plans and findings; adapters never decide policy.

```ts
interface Adapter {
  readonly id: string;
  inspect(): Promise<RuntimeSnapshot>;                          // read-only
  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[]; // pure
  apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult>; // explicit
  verify(desired: Fold): Promise<DriftFinding[]>;
  readPrompt(bot: string, declared: string): Promise<string | null>;
  signals(): Promise<WatchSignals>;                       // liveness/runs/model/key status
}
```

The `local` reference adapter ships for development, tests, and self-hosting a
single machine. Its state root contains `bots/<name>/state.json`,
`bots/<name>/files/<declared prompt path>`,
`bots/<name>/agent-config.json` (mode `0600`; rendered opencode-style config
with secret placeholders), `bots/<name>/secrets/<name>` (files `0600` in a
`0700` directory), `backups/<name>/<timestamp>/` (old state, prompt and agent
config files before mutation; secrets are not copied into backups), and
`history.jsonl` (mode `0600`; apply/restore audit entries with timestamp, actor,
changed bots, action summaries and backup paths — no secret values). Secret
sources resolve from `secretsDir/bots/<bot>/<name>` (per-bot) or
`secretsDir/shared/<name>` (explicitly shared). Snapshots store only
`{ name, sha256 }` secret fingerprints; `plan` emits `write-secret` mode
`update` when source and runtime fingerprints differ (rotation), and `apply`
atomically replaces the scoped file preserving `0600`/`0700`. Missing sources
are errors at plan/apply time (reported separately by `secrets` status).

`signals()` reads an optional `<state>/watch.json` fixture for the local
reference adapter; Docker (`signals.json`) and Orca (live inspection-derived
signals merged with optional `<state>/signals.json` fixture overrides via an
injected runner) sanitize the same live signal contract:

```json
{
  "bots": [{
    "name": "localbot",
    "alive": true,
    "model": "provider/example-model",
    "keys": [{ "name": "provider-key", "present": true }],
    "runs": [{
      "id": "run-1", "job": "daily-review",
      "startedAt": "2026-12-18T15:00:00Z",
      "finishedAt": "2026-12-18T15:01:00Z",
      "status": "success"
    }],
    "container": {
      "name": "localbot-runtime",
      "running": true,
      "bots": ["localbot"],
      "isolation": "ok",
      "ports": [{ "bind": "192.0.2.10", "publish": 6700, "target": 6700, "protocol": "tcp", "listening": true }],
      "mounts": [{ "source": "/srv/localbot/data", "target": "/home/node/.orca", "readOnly": false }],
      "secretModes": [{ "dir": "/run/secrets", "dirMode": "700", "files": [{ "name": "provider_key", "mode": "600" }] }]
    },
    "automations": [{ "name": "daily-review", "id": "auto-1", "enabled": true }],
    "modelCatalog": ["provider/example-model"],
    "agentConfigModel": "provider/example-model",
    "owner": { "homeChat": true, "avatar": true }
  }],
  "errors": [{ "code": "runner-failed", "bot": "localbot", "message": "container inspector exited 1" }]
}
```

Signals are sanitized to known fields only — only names and statuses are kept,
never secret values, key contents or extra fields.

A plan never mutates. An apply backs up state/prompt files before replacing
them and never emits a secret value in plan/apply output, logs, errors, or
backups. The Orca (#8) and Docker/SSH (#9) adapters implement this contract as
described above. See [`PROVISIONING-GAP.md`](PROVISIONING-GAP.md) for the
provisioning coverage record and remaining gaps (live Docker signals, shared
todo/memory MCP servers, evals and browser UI tests).

## Watch checks

`runWatchChecks(context, checks = DEFAULT_WATCH_CHECKS)` is pure and
deterministic against `fold`, runtime snapshot, watch signals, drift findings,
and `now`. Each `WatchCheck` has an `id` and returns structured `WatchFinding`s
with severity `error` or `warning`, sorted errors-first by bot/code/message.

Live signal contract (`WatchSignals`): per-bot `alive`, optional `model`,
`keys` (presence booleans only), `runs`, `container` (`name`, `running`,
`bots`, `isolation: ok|multi-bot`, `ports` with bind/publish/target/protocol/
`listening`, `mounts` with source/target/`readOnly`, `secretModes` directory/
file modes), `automations` (name/id/enabled/ownerOverride), `modelCatalog`,
`agentConfigModel`, and `owner` (`homeChat`/`avatar` booleans), plus top-level
`errors` for partial/failed providers. Sanitizers keep only known fields and
statuses — never secret values, key contents, prompt contents or extra fields.
Missing signal sections and provider errors degrade to warnings, never crashes
or blocking; CLI/API wrap thrown signal providers into a `watch.signal-error`
warning.

- **liveness** — missing signal warns `watch.liveness-unknown`; `alive: false`
  errors `watch.unhealthy`.
- **container** — missing container signal warns
  `watch.container-signal-missing`; not running errors
  `watch.container-not-running`; multiple bots/isolation error
  `watch.multi-bot-container`; missing port/mount/secret-mode sections with
  configured resources warn `watch.port-signal-missing`,
  `watch.mount-signal-missing`, `watch.secret-mode-signal-missing`; missing or
  mismatched ports error `watch.port-mismatch`; unlistening ports error
  `watch.port-not-bound`; missing mounts error `watch.mount-missing`, source
  mismatch `watch.mount-mismatch`, read-only violations `watch.mount-unsafe`;
  unsafe secret directory/file modes error `watch.secret-mode-unsafe` and
  missing binding files error `watch.secret-file-missing`.
- **model-keys** — unresolved policy errors `watch.policy-unresolved`; observed
  runtime model differing from the resolved policy errors `watch.model-mismatch`;
  missing model catalog/agent-config model visits warn
  `watch.model-catalog-signal-missing`/`watch.agent-config-signal-missing`;
  policy or job models absent from the catalog error `watch.model-not-in-catalog`;
  agent config model mismatch errors `watch.agent-config-model-mismatch`;
  missing key-presence signals warn `watch.key-signal-missing`; declared secret
  names missing from stored secrets or marked absent error `watch.key-missing`
  (names only — never values).
- **owner-artifacts** — missing owner signals warn `watch.owner-signal-missing`;
  missing avatar/home chat warn `watch.avatar-missing` / `watch.home-chat-missing`.
- **automations** — missing automation list warns
  `watch.automation-signal-missing`; missing job automation errors
  `watch.automation-missing`; unexpectedly disabled automation errors
  `watch.automation-disabled`; owner-overridden automation warns
  `watch.automation-owner-overridden`.
- **run-history** — for bots with `monitoring.staleRunMinutes`, missing/empty
  runs warn `watch.no-run-history`, invalid timestamps warn
  `watch.invalid-run-history`, latest failed run errors `watch.last-run-failed`,
  and age past the threshold errors `watch.stale-run`.
- **signal-errors** — provider `errors` become deterministic
  `watch.signal-error` warnings containing codes/statuses only.
- **drift** — adapter `verify` findings (`drift.*`) are surfaced as error
  findings, covering charter/job prompt drift and missing/extra runtime state.

`charterfold status`/`watch`, `GET /api/watch` and the console surface these
findings/alerts; Docker/Orca live providers sanitize runner/fixture signals via
the same contract, and fake-runner/fixture tests cover healthy behavior, every
failure mode, missing signals, invalid timestamps and redaction.

Alert dispatch (`dispatchAlerts`) targets error findings for each bot's
`monitoring.alerts`: `webhook:<name>` entries either log dry-run lines or POST a
JSON payload to a configured webhook URL with a timeout, never throwing on sink
failure; unsupported alert schemes are skipped. Non-goals: time-series metrics
storage, auto-remediation, hosted alerting.

## HTTP API and console

`@charterfold/server` (`packages/server`) is a Node 26 `node:http` JSON API over
the shared core, with no build step and no framework. `@charterfold/console`
(`packages/console`) is a React + TypeScript + Vite console using the
Charterfold brand tokens (paper, ink, moss, rust) and responsive/mobile layouts.
The server serves the built console from `packages/console/dist` by default.

```
GET  /api/health    -> { ok, name, adapter } (unauthenticated probe)
GET  /api/models    -> { ok, adapter, models (efforts/defaultEffort/source/fetchedAt/error), source, fetchedAt, error }
GET  /api/fold      -> { ok, bots, findings, summary }   (also /api/validate)
GET  /api/plan      -> { ok, actions, summary: { changes, noOps } }
GET  /api/prompts   -> { ok, diffs, summary }
GET  /api/watch     -> { ok, findings, alerts (dry-run), summary }
GET  /api/secrets   -> { ok, supported, secrets (redacted metadata/fingerprints), summary }
POST /api/apply     -> requires JSON body {"confirm": true}; explicit apply
GET  /api/prompt?bot=&target=&job=       -> desired prompt content/sha256
POST /api/prompt/preview                  -> read-only unified diff for proposed content
POST /api/prompt/edit                     -> requires {"confirm": true}; saves desired prompt
POST /api/prompt/rewrite                  -> read-only review-gated bulk rewrite proposals/diffs
POST /api/prompt/rewrite/stream           -> NDJSON progress events then final proposals
POST /api/prompt/rewrite/apply            -> requires {"confirm": true, "proposals": [...]}; saves selected rewrites
POST /api/policy                          -> requires {"confirm": true, "model": "...", "effort"?: "..."|null}; saves shared model/effort
GET  /api/jobs?bot=                       -> { ok, jobs (redacted), summary }
GET  /api/job?bot=&job=                   -> { ok, job }
POST /api/job/preview                     -> read-only job create/update/delete preview
POST /api/job/create|update|delete        -> requires {"confirm": true}; per-job CRUD
GET  /api/adopt                           -> read-only adoption report from adapter snapshot
POST /api/adopt                           -> requires {"confirm": true}; writes adopted fold with backups/history
GET  /api/bot/restart?bot=                -> { ok, bot, adapter, supported, container?, running?, reason? }
POST /api/bot/restart                     -> requires {"confirm": true, "bot": "..."}; restarts container, records restart-container history
POST /api/bot/remove/preview              -> read-only preview { bot, removeRuntime?, removeSecrets? } -> files, backups, grants, secrets, runtime
POST /api/bot/remove                      -> requires {"confirm": true, "bot": "...", "removeRuntime"?: bool, "removeSecrets"?: bool}; removes fold state, live runtime and secret sources with backups + remove-bot history
GET  /api/orca-runtime?target=            -> read-only Orca runtime status { ok, supported, reason?, latestVersion, targetVersion, lastAppliedVersion, updateAvailable, upToDate, base, bots, warnings }
POST /api/orca-runtime/preview            -> read-only update preview { ok, preview: true, supported, ready, targetVersion, base, bots, rollbackNote, warnings } (also GET ?target=)
POST /api/orca-runtime/update             -> requires {"confirm": true, "targetVersion"?: string}; builds/recreates with rollback, records update-orca-runtime history; failure returns 400 with error + failed step/bot/models + rollback outcome
```

Unknown bots on `/api/bot/remove*` return `404` (`BotNotFoundError`); provision
write failures and remove preflight errors return `400` with the actionable
message in `error`.

- API responses are derived from core and never return secret values; fold
  validation failures on action endpoints return `400` with the same findings
  payload. Unknown routes `404`, wrong methods `405`, malformed or oversized
  bodies `400`/`413`; unexpected errors return a generic `500` with no stack.
- **Adapter selection:** `@charterfold/server` selects the adapter from
  `--adapter local|orca|docker|ssh` when given, otherwise infers it when every
  bot in the fold uses the same `runtime.adapter`. Mixed-adapter folds are
  rejected with `400`. `/api/health` reports the active adapter id (`local`,
  `orca`, `docker`, `ssh`, or `mixed`); live adapters use an injected
  `CommandRunner` (default `LocalCommandRunner`) so the same Orca inspect/plan/
  apply/prompt-diff/watch/apply flow is served to the console and API as the
  CLI. `/api/secrets` returns `supported: false` with an empty list for adapters
  whose secrets are deployment-managed (Orca); the console shows that message
  instead of treating it as an error. Console topbar/apply confirmation show
  the active adapter rather than assuming local.
- **Model catalog:** `GET /api/models` returns the live catalog
  (`models[].id/label/efforts/defaultEffort/isDefault`, `source`, `fetchedAt`,
  `error`) without secret values. For Orca it comes from `agent models`; if the
  command is unavailable the endpoint still returns `200` with `models: []`
  and a clear `error` string so the console can degrade to manual entry. The
  console shared-model control uses selects for model and effort (showing the
  current value as "(not in catalog)" when absent, and a note instead of an
  effort select when the model has no efforts). `POST /api/policy` validates the
  requested model and effort against the live catalog when an adapter catalog
  is available and returns `400` for an unknown model or an effort not supported
  by that model; when the catalog is unavailable validation is skipped and the
  console shows the degraded warning.
- The API binds `127.0.0.1` by default. Multi-user accounts/RBAC/OAuth remain
  non-goals for v0, but an **optional bearer token** can protect `/api/*`:
  configure `CHARTERFOLD_API_TOKEN` or `--token-file <path>` (avoid secrets in
  argv). When set, every `/api/*` route except `GET /api/health` requires
  `Authorization: Bearer <token>` compared via constant-time SHA-256 digest
  comparison and returns `401` with `WWW-Authenticate: Bearer` otherwise.
  `GET /api/health` stays unauthenticated for uptime probes and returns only
  `{ ok, name, adapter }` (no fold, bot, secret or token data). Static console
  assets remain public so the UI can prompt for the token. The console offers
  an explicit "Remember on this device" option: checked stores the token per
  browser profile in `localStorage` (the `charterfold-token` key), unchecked
  keeps it in `sessionStorage` for the tab only; `Forget token` clears both
  stores and `localStorage` takes precedence when both exist. The token is
  attached as `Authorization: Bearer` on API fetches by the console API client,
  which triggers the token prompt on `401`; no token values appear in logs,
  responses or DOM outside the password input.
- The console is a four-view app shell (desktop sidebar, mobile bottom nav):
  **Fold** shows the shared model/effort policy strip above a compact fold
  table with an on-demand detail drawer on desktop / bottom sheet on mobile;
  bot detail also offers an **Add automation** dialog for that bot: it collects
  the job name, cron schedule, prompt path/content and optional timezone, agent,
  model/effort, run mode, enabled flag and shell-free precheck, calls
  `POST /api/job/preview` to show the bot-spec and prompt diffs, and only writes
  through `POST /api/job/create` with `confirm: true` after explicit review
  (backups/history follow the job CRUD contract; invalid input keeps the draft
  and shows the error); Fold also offers the **New bot** wizard (templates,
  forge-neutral identity, charter, runtime capabilities, shared skills, keys,
  MCP servers, preview/confirm) and a **Library access** tab in bot detail;
  **Library** manages CLI capabilities, MCP presets, and shared skills with
  add/edit/grant/remove modals and empty/loading/error/success states;
  **Prompts** pairs a searchable bot/prompt tree with one focused editor with
  Edit/Diff modes and a sticky review-gated save footer; **Review** combines
  plan changes (per-action cards, collapsed no-op bots, explicit review →
  confirm apply footer) with watch health/findings, redacted secret metadata
  and safety notes. The shared model control uses `/api/models` catalog selects
  when available and falls back to text inputs with a clear warning when the
  catalog is unavailable. The UI never reimplements validation.
- **Manual fold edits** (`editSharedModel`, `editPrompt`, `previewPromptEdit`,
  `readPromptContent`, and job CRUD in `jobs.ts`): edits write only
  desired-state files inside the fold (`model-policy.yaml`, an existing
  resolved prompt path selected by bot/target/job, or `bots/<name>.yaml` job
  fields and confined prompt files, no arbitrary filesystem paths), atomically
  and with mode preservation. Before overwriting, the old file is backed up
  under `<stateRoot>/fold-backups/<timestamp>/...` (mode `0600` dirs `0700`,
  never under the fold, never secret files). Each change appends `edit-model` /
  `edit-prompt` / `edit-job` to `<stateRoot>/history.jsonl` with actor/time/
  target/file and SHA-256 old/new hashes — no prompt contents or secret values.
  `charterfold history` renders these entries. Policy/prompt/job writes from
  the API require `{"confirm": true}`; preview is read-only. After editing
  desired state, `plan`/`apply` still carry it to runtime with runtime
  backups/history.
- **Review-gated prompt agent (`inspect` + `rewrite`)** (`proposeRewrites`,
  `applyRewriteProposals`, `buildRewriteMessages`, `writeRewriteRunLog`, and
  `createOpenRouterRewriteProvider` in `rewrite.ts`): a request names `mode`
  (`inspect` or `rewrite`, default `rewrite`), bot scope (`bots`, default all),
  prompt scope (`target: "charter" | "job" | "both"`, optional `jobs` filter),
  instruction, optional `maxTokens` (1–1,000,000; omitted uses provider/model
  default), and the model/effort policy (request override or fold shared policy,
  reported as `request`/`shared`). **One provider call covers one bot across all
  its selected targets** (charter + jobs together); job-only runs include the
  current charter as reference context (not a requested target). Only selected
  resolved prompt contents, metadata repo, instruction and reference charter
  enter the provider context — never secrets or unrelated files.
  Providers implement `RewriteProvider.complete(input, { onDelta?, signal? })`
  and return structured `{ summary, items, usage? }`; the OpenRouter provider
  reads `CHARTERFOLD_OPENROUTER_KEY_FILE` (a `0600` path read per request; takes
  precedence) or `CHARTERFOLD_OPENROUTER_API_KEY` / `OPENROUTER_API_KEY`, plus
  optional `CHARTERFOLD_OPENROUTER_ENDPOINT` from the environment, never
  argv/specs/logs/errors, strips an `openrouter/` model prefix for the API
  call, parses the model's JSON response (targets `charter`/`job` with job
  names echoed), streams deltas when requested, and fails clearly on
  `finish_reason=length` truncation ("Raise Max output tokens…"). Up to three
  bot requests run concurrently by default.
  `inspect` returns summary/issues/suggestions per target with no proposed
  content and no writes. `rewrite` returns per-target unified diffs, old/new
  SHA-256 hashes, proposed editable content, changes/summary/usage; per-bot
  provider errors or omitted targets are reported on that bot/target without
  aborting other bots, and requests can be cancelled via the abort signal.
  Nothing writes until explicit confirm. Applying validates every proposal,
  rejects stale `oldSha256` before writing any prompt, backs up old prompt files
  under `fold-backups/`, writes atomically preserving mode, and records
  `edit-prompt` history entries with hashes only. Each run writes a secret-free
  audit log to `<stateRoot>/rewrite-runs/<timestamp>-<mode>.json` (mode `0600`,
  keeping the latest 50; names/hashes/status/summary/usage only — never prompt
  content, instruction, secret values or credentials). Tests use fake
  providers/fetch only — no network or real credentials.
  CLI `charterfold prompt rewrite [fold] --instruction <text> [--mode
  inspect|rewrite] [--bot <name> | --bots <a,b>] [--target charter|job|both]
  [--jobs <a,b>] [--model <id>] [--effort <id>] [--max-tokens <n>] [--stream]
  [--confirm --state <dir>] [--json]` previews diffs/findings and writes
  nothing without `--confirm` (only valid in rewrite mode); `--stream` writes
  per-bot progress to stderr. HTTP API: `POST /api/prompt/rewrite` runs a
  preview/inspect read-only; `POST /api/prompt/rewrite/stream` returns
  `application/x-ndjson` progress events (`start`, `bot-start`, `delta`,
  `bot-complete`, `complete`, `cancelled`, `error`); aborting the request
  cancels in-flight provider calls; `POST /api/prompt/rewrite/apply` requires
  `{"confirm": true, "proposals": [...]}`. The console Prompts view exposes a
  prompt-agent panel: bot checkboxes, Inspect only / Propose rewrites mode,
  target scope, model/effort select, optional max output tokens, instruction
  with starter presets (Audit all prompts / Tighten & clarify / Align shared
  rules / Fix charter drift), one streaming card per selected bot with target
  tabs (SOUL.md + each job) showing summaries/issues/suggestions or an editable
  proposed prompt + live line diff, per-target review→confirm Apply, Apply all
  proposed, and Cancel run that aborts pending requests while keeping completed
  bot cards. Apply saves desired-state rewrites only; live apply stays explicit
  in Review.
- Run locally: `npm run build` then
  `npm run server -- --fold <fold> --state <dir> [--secrets-dir <dir>] [--adapter local|orca|docker|ssh] [--remote-runtime-root <dir>] --port 8787`;
  for console development run the server and `npm run dev:console` (Vite proxies
  `/api` to the server).
- `packages/console/public/favicon.svg` is copied unchanged from the Penpot mark,
  and the console corner/mobile `BrandMark` renders that exported `/favicon.svg`
  asset (never a hand-drawn inline SVG).

## Official MCP server

`@charterfold/mcp` (`packages/mcp`, executable `charterfold-mcp`) exposes the
Charterfold control plane over MCP while sharing `@charterfold/core` policy,
validation, backups, history and secret redaction with the CLI, API and console.
A new feature is not complete until this MCP server exposes it (or records in
this spec why it cannot/should not be exposed).

- **Modes.** Local fold mode (default) reads a fold + adapter state directly
  (`--fold`/`CHARTERFOLD_FOLD`, `--state`/`CHARTERFOLD_STATE_DIR`,
  `--secrets-dir`/`CHARTERFOLD_SECRETS_DIR`, `--adapter`/`CHARTERFOLD_ADAPTER`,
  `--remote-runtime-root`, `--runtime-root`/`CHARTERFOLD_RUNTIME_ROOT`, optional
  injected runner/provider in tests). Remote
  API mode uses `--api-url`/`CHARTERFOLD_API_URL` and talks to a running
  `charterfold-server` over HTTP with a bearer token from
  `CHARTERFOLD_API_TOKEN` or a `0600` file (`--token-file` /
  `CHARTERFOLD_API_TOKEN_FILE`) — never an argv value.
- **Transports.** stdio by default (newline-delimited JSON-RPC 2.0; responses
  only on stdout, queue-ordered; batches and notifications supported). Optional
  Streamable HTTP via `--http-port`/`CHARTERFOLD_MCP_HTTP_PORT` (default bind
  `127.0.0.1`, `--http-path` default `/mcp`, stateless JSON responses, optional
  bearer token from `CHARTERFOLD_MCP_HTTP_TOKEN` or `--http-token-file` with
  constant-time SHA-256 digest comparison). Protocol methods: `initialize`
  (negotiates `2025-06-18`/`2025-03-26`/`2024-11-05`), `ping`, `tools/list`,
  `tools/call`, empty `resources/list`/`prompts/list`; unknown methods return
  JSON-RPC `-32601`, parse errors `-32700`, invalid params `-32602`.
- **Read-only tools.** Always enabled: `charterfold_fold`,
  `charterfold_validate`, `charterfold_list`, `charterfold_effective`,
  `charterfold_plan`, `charterfold_models`, `charterfold_prompt_read`,
  `charterfold_prompt_diff`, `charterfold_prompt_rewrite_preview`,
  `charterfold_jobs_list`, `charterfold_job_get`, `charterfold_job_preview`,
  `charterfold_history`, `charterfold_secrets`, `charterfold_status`,
  `charterfold_watch` (dry-run alerts only), `charterfold_adopt_preview`,
  `charterfold_bot_remove_preview` (preview with optional `removeRuntime` /
  `removeSecrets` flags, default true), `charterfold_orca_runtime_status` and
  `charterfold_orca_runtime_preview` (read-only Orca runtime status/preview with
  optional `targetVersion`).
  Schemas are deterministic JSON Schema objects derived from the core types;
  results are JSON text content and never include secret values, tokens, prompt
  contents in logs/history, or raw stacks.
- **Mutating tools are opt-in and confirm-gated.** `charterfold_apply`,
  `charterfold_policy_edit`, `charterfold_prompt_edit`,
  `charterfold_prompt_restore`, `charterfold_prompt_rewrite_apply`,
  `charterfold_adopt`, `charterfold_job_create`, `charterfold_job_update`,
  `charterfold_job_delete`, `charterfold_bot_restart`,
  `charterfold_bot_remove` and `charterfold_orca_runtime_update` (downloads and
  verifies the target release, builds/recreates Orca bot images with rollback and
  records hash/path-only `update-orca-runtime` history) are omitted from
  `tools/list` unless the server was
  started with `--enable-mutations` or `CHARTERFOLD_MCP_ENABLE_MUTATIONS=1`.
  Even then every call requires `confirm: true`; preview tools remain read-only.
  Mutations keep the same core contract: `editSharedModel`/`editPrompt`/job CRUD
  preflight stale hashes, back up old files under `<stateRoot>/fold-backups/`,
  append hash-only `history.jsonl` entries, refuse arbitrary paths, and never
  expose secrets. Adoption still requires `override: true` when replacing
  differing files/owner resources.
- **API additions for parity.** `GET /api/history` exposes the adapter's
  secret-free history (or `supported: false` when unavailable), and
  `POST /api/prompt/restore` requires `{"confirm": true, "bot": "<name>"}` plus
  an optional state-relative `backup`; restore never touches secrets and
  appends a `restore` history entry. `GET /api/adopt` accepts optional
  `sharedModel`/`sharedEffort` query overrides and `POST /api/adopt` accepts
  optional `sharedEffort` alongside `sharedModel`.
- **Publishing and auth boundary.** The package ships an executable bin
  (`charterfold-mcp`) and `npm-publish.yml` publishes `@charterfold/core` then
  `@charterfold/mcp` on `v*` tags via npm trusted publishing/provenance (the
  author must bootstrap both names and set the trust entry before the first
  automated release); the multi-arch `ghcr.io/charterfold/charterfold-mcp`
  image is built and attested from the same `ghcr-publish.yml` workflow on
  `main`/`v*` tags, runs non-root, ships no secrets, and expects folds at
  `/fold` with state at `/state`. stdio inherits
  the launching process's trust; HTTP is loopback-first with optional bearer
  token and no multi-user RBAC/OAuth in v0. Server-initiated SSE/push streams
  and hosted MCP service are non-goals.

## Security model

- **Self-hosted by default.** Runs on the operator's machines; no hosted control
  plane, no shared vendor key.
- **Own keys and subscriptions.** Provider accounts stay the operator's.
- **Secrets are files.** `0600` files in `0700` directories (or an external vault
  reference); specs point at them, never embed values. Secrets never appear in
  plan/validate output, logs, errors, or test fixtures.
- **Review before apply.** Prompt/model changes are diffed and backed up; apply
  is an explicit command, not a side effect of validation or planning.
- **Drift is a first-class signal.** Desired state and live state are compared,
  not assumed.
- **Hostile paths are rejected.** Prompt paths are confined to the fold root;
  symlink escapes are refused before any file is read or written. Agent config
  rendering and in-place writes refuse symlinks, missing targets and backup
  paths colliding with the target, and keep secret values out of rendered files.

## Non-goals

- Not a hosted bot SaaS and not a model gateway.
- Not a general agent framework or workflow DAG builder.
- Not a replacement for the operator's coding agent or for Git.
- Not a secret manager — secrets stay file-based or in the operator's vault.
- Not a Kubernetes control plane in v0 (later, behind the adapter boundary).

## Roadmap

Mapping of site phases to GitHub issues (see the issue list for current state):

1. **Core spec + fold validation** — `@charterfold/core` spec schema, fold loader,
   deterministic findings, `charterfold validate`, tests
   ([#1](https://github.com/charterfold/charterfold/issues/1),
   [#2](https://github.com/charterfold/charterfold/issues/2)).
2. **Adapters + plan/apply** — adapter contract, pure `planFold` engine, `local`
   reference adapter, read-only plan, reviewable apply with backups ([#3](https://github.com/charterfold/charterfold/issues/3));
   per-bot/shared secrets scoping, hash-only rotation fingerprints and redacted
   `secrets` status ([#20](https://github.com/charterfold/charterfold/issues/20),
   [#10](https://github.com/charterfold/charterfold/issues/10)); default/per-bot
   MCP server configuration with `npx`/`uvx` command+args and secret env refs
   ([#19](https://github.com/charterfold/charterfold/issues/19)); runtime
   provisioning schema (image recipe/override, container policy, ports, volumes,
   env) and secret injection bindings ([#23](https://github.com/charterfold/charterfold/issues/23),
   [#24](https://github.com/charterfold/charterfold/issues/24)); scheduled job
   automation fields and per-job independent plan actions
   ([#25](https://github.com/charterfold/charterfold/issues/25)); deterministic
   model/MCP agent-config rendering, in-place bind-mount-safe writes and
   `update-agent-config` drift
   ([#26](https://github.com/charterfold/charterfold/issues/26)); pinned
   runtime base image/toolchain recipes and thin per-bot derivations
   ([#29](https://github.com/charterfold/charterfold/issues/29)); Docker/SSH
   adapter generating per-bot runtime dirs/Compose over an injected SSH runner
   ([#9](https://github.com/charterfold/charterfold/issues/9)); live Orca
   runtime transport with in-container automation ops, owner-action reporting,
   in-place config writes and model catalog validation
   ([#8](https://github.com/charterfold/charterfold/issues/8)); confirm-gated
   Orca container provisioning from the declarative `runtime` spec (host tree,
   per-bot image, Compose/container, read-only secret mounts, drift, rollback
   and owner handoff) ([#70](https://github.com/charterfold/charterfold/issues/70)); read-only
   adoption preview and confirm/override-gated fold import
   ([#28](https://github.com/charterfold/charterfold/issues/28)).
3. **Prompt + model governance** — shared/exception model policy resolution,
   prompt diffs, backup restore, local change history, bot listing with effective
   policy ([#4](https://github.com/charterfold/charterfold/issues/4)); manual
   shared-model/prompt editing in API + console with review, backups, and edit
   history ([#21](https://github.com/charterfold/charterfold/issues/21)); the
   review-gated bulk rewrite agent ([#13](https://github.com/charterfold/charterfold/issues/13))
   and eval/smoke-run harness ([#14](https://github.com/charterfold/charterfold/issues/14))
   — rewrite agent is implemented; eval/smoke-run harness is left undone.
4. **Watch** — `WatchCheck` contract, liveness, model/key consistency,
   stale-run/run-history and drift checks, live Orca signals derived from
   inspection, webhook dry-run/send dispatch, CLI `status`/`watch`
   ([#5](https://github.com/charterfold/charterfold/issues/5)). Non-goals:
   time-series metrics store, auto-remediation, hosted alerting.
5. **Console + HTTP API** — Node 26 JSON API and brand-token React console over
   the shared core, explicit confirm apply, read-only plan/prompts/watch views,
   focused Fold/Prompts/Review app shell and review-gated prompt-agent panel
   ([#6](https://github.com/charterfold/charterfold/issues/6),
   [#41](https://github.com/charterfold/charterfold/issues/41)), packaged in
   the Docker image via `server` mode
   ([#15](https://github.com/charterfold/charterfold/issues/15)), optional
   bearer-token API protection with console token prompt/persistence
   ([#22](https://github.com/charterfold/charterfold/issues/22),
   [#40](https://github.com/charterfold/charterfold/issues/40)), console
   add-automation dialog with preview/confirm job creation
   ([#44](https://github.com/charterfold/charterfold/issues/44)); browser-level
   UI tests ([#16](https://github.com/charterfold/charterfold/issues/16))
   are left undone. The official MCP server (`@charterfold/mcp`, stdio +
   optional bearer-gated HTTP, read-only tools by default with opt-in
   confirm-gated mutations and multi-arch GHCR image) is implemented
   ([#31](https://github.com/charterfold/charterfold/issues/31)). The console
   also includes the Library page for CLI capabilities, MCP presets and shared
   skills, the New bot provisioning wizard, bot Library access tab, and
   workload templates ([#12](https://github.com/charterfold/charterfold/issues/12),
   [#32](https://github.com/charterfold/charterfold/issues/32),
   [#50](https://github.com/charterfold/charterfold/issues/50),
   [#51](https://github.com/charterfold/charterfold/issues/51),
   [#52](https://github.com/charterfold/charterfold/issues/52)).
6. **Later** — GitOps reconciliation, prompt evals + smoke runs, cost/budget
   alerts, Kubernetes adapter, and opt-in shared todo/memory MCP servers with
   configurable boundaries built on the MCP config layer
   ([#17](https://github.com/charterfold/charterfold/issues/17),
   [#18](https://github.com/charterfold/charterfold/issues/18)). Independent
   per-job automation CRUD API/CLI is implemented in
   ([#30](https://github.com/charterfold/charterfold/issues/30)).

CI runs typecheck, tests, and the site build on every push and PR
([#7](https://github.com/charterfold/charterfold/issues/7)). Official
multi-arch Docker images for Charterfold and the MCP server are published to
GHCR on pushes to `main`/`v*` tags ([#11](https://github.com/charterfold/charterfold/issues/11),
[#31](https://github.com/charterfold/charterfold/issues/31)).

## What v0 leaves open

Deferrals get one `left-undone` issue each, linked here, so they are searchable
and not lost in PR prose:

- [#14](https://github.com/charterfold/charterfold/issues/14) — prompt evaluation and smoke-run harness
- [#16](https://github.com/charterfold/charterfold/issues/16) — browser-level console UI tests and screenshots
- [#46](https://github.com/charterfold/charterfold/issues/46) — npm bootstrap/trust and GHCR visibility for `@charterfold/mcp`

