# AGENTS.md — working in Charterfold

Read [`docs/SPEC.md`](docs/SPEC.md) before changing behaviour. This file is the
short list of rules that are easy to break.

**Aster is she/her.** Use those pronouns in every comment, doc, prompt and commit
message here.

## House rules

- **Node 26 + TypeScript, erasable syntax only** (no `enum`, no `namespace`, no
  constructor parameter properties) so Node runs the `.ts` directly — **no build
  step** for services, scripts and the CLI. `.ts`/`.tsx`, never new `.js`/`.mjs`.
- **React + TypeScript (Vite)** for the landing/docs site and any future console.
- Root is an **npm workspace**: `site/` (`@charterfold/site`), `packages/core`
  (`@charterfold/core`), `packages/cli` (`charterfold`). The published packages
  keep the npm layout in mind; the CLI runs from source during development.
- Run heavy commands (typecheck, tests, builds, installs) **one at a time**.

## Invariants — do not break these

- **A public repo starts with an issue.** File or extend a GitHub issue before a
  feature or bug fix; reference it in commits/PRs (`Closes #N`). Use
  `issue-repo-check.sh charterfold charterfold --public-context` first.
- **UI changes always include UI screenshots in the PR body.** A mockup link is
  not a screenshot: embed rendered implementation screenshots using a
  `pr-assets/<name>` asset branch (commit-pinned `blob/<sha>/<path>?raw=true`
  URLs). CI fails pull requests touching `packages/console/src`,
  `packages/console/public`, `site/src`, or `site/public` when the PR body has
  no embedded image. The Penpot instance is a private surface: never link its
  host, team/file/page IDs, or private file/page names in public PRs, issues,
  commits or docs — attach exported renders instead; CI rejects PR bodies
  referencing the private instance hosts.
- **Every new feature includes its MCP server addition.** A new capability, API
  route, CLI command, console workflow or adapter feature is not done until the
  official Charterfold MCP server (`packages/mcp`, `@charterfold/mcp`) exposes it
  with deterministic schemas derived from `@charterfold/core` — read-only tools
  by default, and mutating tools opt-in per call with confirmation, backups,
  history, path confinement and secret redaction matching the CLI/API. Tests and
  docs cover the new MCP tools. If a feature genuinely cannot or should not be
  exposed over MCP, record that decision and the reason in `docs/SPEC.md`.
- **Secrets never enter the repo and are never printed.** Secret files stay on
  the host as `0600` files (directories `0700`). Specs reference secret paths,
  never values. Never read, log, echo or serialize a secret's contents — plan
  and validation errors can carry names and paths only.
- **Desired state stays plain.** `bots/<name>.yaml`, optional `model-policy.yaml`
  plus Markdown prompts; no generated state or hidden databases in the source of
  truth. Any bot using `modelPolicy: shared` requires `model-policy.yaml`
  (`apiVersion: policy/v1alpha1`, `kind: ModelPolicy`, `shared.model` plus
  optional `shared.effort`); explicit `{ model, effort? }` exceptions win with
  source `bot-exception`; job `effort` overrides inherited effort. Keep
  `model-policy.yaml` in test fixtures that use shared policies.
- **Secrets are per-bot by default; shared use is explicit.** Bot specs list
  secret names only. `secrets.yaml` (`secrets/v1alpha1` / `SecretsPolicy` /
  `shared: [{ name, allowBots }]`) opts shared names in for an explicit bot
  allow list; duplicate non-shared names error `secret.name-conflict`, sharing
  outside allowBots errors `secret.not-allowed`. Local sources live under
  `<secretsDir>/bots/<bot>/<name>` or `<secretsDir>/shared/<name>`; snapshots
  store only `{ name, sha256 }` fingerprints and rotation plans emit
  `write-secret` update. Never expose values in backups/history/plan/apply/logs/
  CLI/API/console/errors — tests use canary values to enforce this.
- **Runtime provisioning schema is declarative and validated only.** `runtime`
  optionally carries `image` (recipe + `override.base`/`override.tools`),
  `container` (non-root user, restart, sizes, shell-free command/args),
  `ports` (Orca adapter requires host/container parity), `volumes`, non-secret
  `env`, and `secretBindings`. Bindings map declared secret names to
  `targetDir`/`fileName`/`readOnly: true` and consumers `env-at-startup`
  (unique `envName`), `wrapper` (`gh`/`git`/`gh-git`), or `ssh-deploy-key`
  (`knownHostsSecret` must be another declared secret). Secret values never go
  in any provisioning field; local adapter ignores provisioning fields with a
  `runtime.local-ignored` warning. Source layout stays
  `<secretsDir>/bots/<bot>/<name>` / `<secretsDir>/shared/<name>`; generic
  wrapper templates live in `templates/runtime/`.
- **Job automations are independent resources.** Jobs keep their stable
  `name` key per bot and support optional `timezone`, `agent`, `model`,
  `effort`, `runsIn` (`new`/`existing`, default `new`), shell-free `precheck`
  (`command`/`args`/`timeoutSeconds`), and `enabled` (default `true`). Job
  `model` overrides bot/shared policy (`job-exception`), otherwise it inherits
  effective bot policy. Plan emits per-job `create-job`/`update-job`/
  `remove-job` without forcing bot create/update; precheck commands are never
  executed by validate/plan/apply. Per-job CRUD lives in `packages/core/src/jobs.ts`
  (CLI `jobs list|get|create|update|delete`, API `/api/jobs` and `/api/job*`):
  mutations are previewable read-only and confirm-gated in the API, address the
  stable `(bot, job)` key only, reject unknown/duplicate/cross-bot targets and
  escaping prompt paths, back up under `<state>` `fold-backups/`, and append
  `edit-job` history entries with hashes only — never prompt contents or
  secret values. Deleting a bot covers its jobs; job-only changes never force
  bot/container recreation.
- **MCP servers are opt-in config only; commands never run on the host.**
  `mcp.yaml` (`mcp/v1alpha1` / `McpConfig` / `servers`) defines defaults and
  `bots/<name>.yaml` `mcp.servers` overrides/adds/disables (`enabled: false`).
  Commands are shell-free `command` + `args` arrays (`npx`/`uvx` or safe
  absolute/relative executable paths; shell interpreters/metacharacters/`..`
  rejected) executed only inside bot containers at runtime —
  `validate`/`plan`/`apply` never spawn them. `env` values must be `{secret}`
  or `{value}`; secret refs must be declared in that bot's `runtime.secrets`.
  Effective config resolves via `resolveMcpConfig`; plan emits `update-mcp` and
  drift reports `drift.mcp-config`; never put secret values in MCP
  config, plan/history/API/console.
- **Agent config is rendered deterministically and written in place.** Core
  `renderAgentConfig` renders effective model + MCP config into `opencode`
  (default) or `generic` JSON with `{secret:<name>}` placeholders only; plan
  emits `update-agent-config` and drift reports `drift.agent-config`. Local
  adapter stores `bots/<name>/agent-config.json` (mode `0600`) and applies
  updates through `writeFileInPlace` (truncate/write, no rename, preserving
  inode and mode, backing up previous content, refusing missing/symlink
  targets). CLI/API/console expose redacted `agentConfig` metadata only — never
  secret values.
- **Manual fold edits are confirm-gated, backed up, and confined.** API/console
  edits use `editSharedModel` / `editPrompt` from core: only `model-policy.yaml`
  or an existing resolved prompt path selected by bot/target/job can be written
  (atomic, mode-preserving); no arbitrary paths. Old desired files are backed up
  under `<stateRoot>/fold-backups/<timestamp>/...` (never inside fold), and
  `history.jsonl` appends `edit-model`/`edit-prompt` entries with actor/time/
  target/SHA-256 hashes only — never prompt contents or secret values. API
  writes require `{"confirm": true}`; preview is read-only. Console editors must
  show review → confirm before saving.
- **Bulk prompt agent is review-gated, per-bot, secret-free, and stale-checked.**
  Core `proposeRewrites` / `applyRewriteProposals` / `buildRewriteMessages` /
  `writeRewriteRunLog` (`rewrite.ts`) support `inspect` and `rewrite` modes,
  scope bots/target/jobs, and resolve model policy (request override or shared).
  One provider call covers one bot across all its selected targets; job-only
  runs include the charter as reference context. Provider context includes only
  selected prompt contents, metadata repo, instruction and reference charter —
  never secrets or unrelated files. Providers implement
  `RewriteProvider.complete(input, { onDelta?, signal? })` and return structured
  `{ summary, items, usage? }`; the OpenRouter adapter reads
  `CHARTERFOLD_OPENROUTER_KEY_FILE` (a `0600` path read per request) or
  `CHARTERFOLD_OPENROUTER_API_KEY`/`OPENROUTER_API_KEY` (and optional
  `CHARTERFOLD_OPENROUTER_ENDPOINT`) from env only — never argv/specs/logs/
  errors, strips an `openrouter/` prefix, reports `finish_reason=length`
  truncation, supports cancellation, and runs up to three bot requests
  concurrently. Proposals are unified diffs with
  old/new SHA-256; nothing writes until explicit confirm. Apply rejects stale
  `oldSha256` before writing any prompt, backs up under `fold-backups/`, and
  records `edit-prompt` history with hashes only. Run logs under
  `<stateRoot>/rewrite-runs/` are `0600`, prune to 50, and store
  names/hashes/status/summary/usage only — never prompt content, instruction,
  secrets or credentials. CLI/API/console expose inspect/rewrite, maxTokens,
  streaming per-bot progress, cancellation, editable proposals and per-target
  or apply-all confirm; tests use fake providers/fetch only.
- **Adoption is preview-first and override-gated.** `adopt.ts` turns an adapter
  snapshot + prompt contents into a redacted report (provisioning, secrets by
  name/binding presence only, owner artifacts, automation IDs, unmappable
  fields, conflicts) and proposed fold files. Writes require explicit
  confirmation (`confirm: true`, CLI `--confirm` or `--preview`), refuse path
  escapes/symlinks/`MEMORY.md` and error findings, require `override: true` to
  replace differing fold files or claim owner-overridden automations, back up
  old fold files under `<stateRoot>/fold-backups/`, append `adopt` history with
  file paths/hashes only, preserve unknown/owner-owned files and existing bots
  absent from the snapshot, and converge to a no-op plan for an accurate
  snapshot. Adoption never mutates containers/data/secret mounts or extracts
  secret values.
- **Prompt restores and history are auditable and secret-free.** `prompt diff`
  compares desired vs live `readPrompt` content via SHA-256/patch; `prompt restore`
  only restores from `backups/<bot>/` (latest by default), never touches secrets,
  and appends a `restore` history entry. `history.jsonl` entries hold timestamp,
  actor, changed bots, action summaries and backup paths — never secret values.
- **Watch checks are pure and signals are sanitized.** `runWatchChecks` is
  deterministic against fold/snapshot/signals/drift/`now`, errors sort before
  warnings, and messages contain only secret/key/file names and statuses.
  `signals.ts` sanitizes the live contract (`container` running/isolation/
  ports/mounts/secret modes, `automations`, `modelCatalog`, `agentConfigModel`,
  `owner`, `errors`) and drops unknown fields/values like key tokens or run
  outputs; local `watch.json`, Docker `signals.json` and Orca providers share it.
  The Orca adapter derives live per-bot signals from inspection (liveness,
  container running/isolation/mounts, owner, automations with IDs/enabled/
  owner-override, agent-config model, catalog) and merges optional fixture
  overrides; failures degrade to warnings, never crashes or secret data.
  Checks cover liveness/container/ports/mounts/secret modes/model+key/catalog/
  agent-config consistency/owner artifacts/automations/run-history/signal
  errors/drift; missing signals and failed providers degrade to warnings, never
  crashes or blocks. Alert dispatch defaults to dry-run logging for
  `webhook:<name>`, supports `--send-alerts` webhook POSTs with a timeout, and
  swallows sink failures — never throw or block watch runs.
- **Prompt paths are confined to the fold root.** Validation rejects absolute
  paths, `..` escapes and symlinks that resolve outside the fold.
- **Review before apply.** Prompt/model changes are diffed and backed up before
  anything is written. `plan` is read-only; only an explicit `apply` mutates a
  runtime. Backups hold old state/prompt files only — never secret files — and
  secret values never appear in plan/apply JSON, logs, errors or test fixtures.
- **Plan is pure.** `planFold(desired, snapshot)` is deterministic and side-effect
  free; adapters only inspect, execute actions, and report drift. Apply verifies
  each prompt fingerprint before writing and refuses on a stale plan.
- **No live host in tests.** Unit and fixture tests use temp directories and
  fake adapters. Never run `apply` against a real host from a test.
- **This repo and charterfold.dev are public: never put real homelab inventory
  in them.** Aster's running bots, their names, hostnames, host placements,
  private service/console names and inventories are private. Every example,
  fixture, doc and site snippet uses fictional placeholders (`examplebot`,
  `example/examplebot`, `host:worker-1`, documentation IPs such as
  `192.0.2.10`); never copy a live bot spec, host name, secret file name or
  internal service detail into the public tree. Keep provisioning-gap notes
  generic (`docs/PROVISIONING-GAP.md`) — internal case studies stay in private
  memory/tasks.

- **Parity means the old deployment's actual feature surface.** Before calling a
  replacement ready to cut over, inventory every workflow the old system offers
  (inspect vs rewrite, per-bot batching, editable proposals, cancel/limits, run
  logs, live health signals) and implement/verify each item — do not stop at a
  narrower public issue checklist or defer parity work to `left-undone` issues
  without asking. This went wrong on 2026-12-29: #42/#43 parity refinements were
  deferred after the swapover milestone closed and Aster corrected it; both were
  implemented before cutover was called ready.

## Layout

```
docs/SPEC.md             Design brief and contracts (source of truth)
docs/PROVISIONING-GAP.md Provisioning gap analysis (analysis only; no private data)
scripts/dev.ts           Parallel API + console dev runner (`npm run dev`)
packages/core/src/       @charterfold/core — spec schema, fold loader, validation, adapters, watch
packages/cli/src/        charterfold CLI (Node util.parseArgs, --json output)
packages/server/src/     @charterfold/server — Node 26 node:http JSON API + static console serving
packages/mcp/src/        @charterfold/mcp — official MCP server (stdio + optional HTTP, core-backed)
packages/console/src/    @charterfold/console — React + Vite console (brand tokens, responsive)
site/                    React + Vite landing/docs site (deployed to charterfold.dev)
examples/                Fictional sample folds used in docs and tests
brand/                   Penpot-exported mark, social card, README banner
Dockerfile               Node 26 runtime image (non-root node user, /state default)
Dockerfile.mcp           Node 26 MCP server image (non-root, stdio default, /fold + /state)
.github/workflows/       CI, GHCR publish (main/v*: main + MCP), npm publish (v*), Pages deploy
```

## Decisions that bite

- **Validation is pure and deterministic.** Findings are sorted (errors then
  warnings, by bot then field) with stable codes, so tests and `--json` do not
  drift.
- **Brand assets come from Penpot.** `brand/` and `site/public/favicon.svg` are
  exported from the Penpot file **Charterfold — Brand** (`02 Primitives`), not
  hand-drawn in the repo.
- **The CLI and console speak the same domain model** from `@charterfold/core`;
  keep policy and parsing out of UI/CLI/API adapters. Console favicon is copied
  unchanged from the Penpot mark (`site/public/favicon.svg`).
- **The MCP server is the third surface over core, alongside CLI/API/console.**
  `packages/mcp` (`@charterfold/mcp`, `charterfold-mcp`) serves stdio by default
  and optional Streamable HTTP (`--http-port`, loopback-first, optional bearer
  token), with local fold mode (`--fold`/`--state`/`--secrets-dir`/adapter) and
  remote API mode (`--api-url` + token env/`--token-file`, never argv values).
  Read-only tools are always available; mutating tools are omitted from
  `tools/list` unless `--enable-mutations`/`CHARTERFOLD_MCP_ENABLE_MUTATIONS=1`
  and every call requires `confirm: true`. Mutations keep the core backups,
  hash-only history, path confinement and secret redaction. `Dockerfile.mcp`
  and the `ghcr-publish.yml` matrix publish `ghcr.io/charterfold/charterfold-mcp`
  (non-root, stdio default, `/fold` + `/state`); tests use fixtures and fake
  providers only.
- **API is loopback-first, secret-free, and optionally token-gated.**
  `@charterfold/server` binds `127.0.0.1` by default; no
  multi-user RBAC/OAuth in v0 (non-goal). Optional bearer token comes from
  `CHARTERFOLD_API_TOKEN` or `--token-file <path>` (never accept secrets via
  argv); when set, all `/api/*` routes except unauthenticated minimal
  `GET /api/health` require `Authorization: Bearer` using
  constant-time SHA-256 digest comparison, static console assets stay public,
  and the console stores the token in sessionStorage by default or per browser
  profile in localStorage only when "Remember on this device" is checked;
  `Forget token` clears both (`tokenStore.ts`/`api.ts`, tested with fake
  storage/fetch), and the API client attaches the bearer header and raises the
  401 token prompt callback. Never return secret/token values, stacks or raw
  file paths in errors. `POST /api/apply`
  requires JSON `{"confirm": true}` and applies through the active adapter
  (`local`, `orca`, `docker`, `ssh`), selected explicitly via `--adapter` or
  inferred when every bot in the fold uses the same `runtime.adapter`; mixed
  folds are rejected. Live adapters use `LocalCommandRunner` (injectable in
  tests); `/api/secrets` reports `supported: false` for adapters without secret
  management (orca). Validation/plan/prompts/watch/apply all derive from core.
  Console never reimplements validation.
- **Root `npm run build` builds site + console.** CI/Pages depend on both
  building; the console is served by the server from `packages/console/dist`.
- **Dev entry points:** `npm run dev` (`scripts/dev.ts`) runs the API server and
  console Vite dev server in parallel with prefixed output and signal cleanup
  (default fold `examples/localbot`, state `.charterfold/state` — gitignored);
  `npm run dev:docs` runs the landing/docs site; `npm run dev:console` and
  `npm run server` run each alone. Extra `npm run dev -- <args>` go to the API
  server; set `CHARTERFOLD_DEV_FOLD`/`CHARTERFOLD_DEV_STATE`/
  `CHARTERFOLD_DEV_SECRETS_DIR` to override dev defaults.
- **Local, Orca, and Docker/SSH adapters are wired to `plan`/`apply`.** The
  `OrcaAdapter` uses an injected `CommandRunner` (fake runners only in tests):
  live `orca-ide` CLI inspect (`bot list`, `automations list/show/edit/create/
  remove`, `agent models` run through `docker exec -u <user> <container>`),
  per-job automation edits with inline `--prompt` and effective model sync,
  re-read + automation-ID-churn/owner-override refusal, host-side in-place
  `opencode.json` merge preserving unknown keys/permissions/existing MCP layout
  (single-file read-only bind mount), in-container `tee` SOUL.md writes, model
  catalog validation, and explicit `owner-action` pending reporting for
  bot/pairing/avatar/home-chat UI steps. `OrcaAdapter` also provisions missing
  or drifted declared `runtime` state (#70): `plan` emits `update-container`
  (`mode: create|update`, `changes`, `composeSha256`) and owner actions; apply
  materializes host bind directories, seed-only single-file mounts (never
  clobbering existing files or bot-owned `MEMORY.md`), a thin per-bot
  `templates/runtime` image build (optional tool-profile base derivation),
  Compose/container start with declared fields/ports/volumes/env/labels, and
  `0600`/`0700` read-only secret mounts plus env/wrapper manifest wiring
  without ever placing secret values in Dockerfiles/Compose/argv/logs/backups/
  history/errors (host paths and known secret values are scrubbed from
  provisioning errors). Provisioning is rollback-safe/retryable, refuses stale
  plans and container renames, reports drift via `drift.container-config`, and
  tracks container-only bots (`botExists: false`) until the owner creates the
  bot card. CLI/API/MCP pass `--secrets-dir` into the Orca adapter. Backups
  live under `<state>/backups/` and history hashes only (never overwriting
  bot-owned `MEMORY.md`). CLI infers
  `orca` from `spec.runtime.adapter` and requires `--secrets-dir` when
  materializing declared secrets. The local adapter state
  root stores `bots/`, `files/`, `secrets/`, `backups/`; the `DockerAdapter`
  (`docker`/`ssh` ids) generates per-bot runtime directories with
  `compose.yaml`, `agent-config.json`, `env-at-startup.list`, prompts and
  `0600` secrets, emits `update-container` / `drift.container-config`, and uses
  an injected `CommandRunner` (`rsync --inplace` + `ssh … docker compose`) so
  tests use fake runners only and secret values never reach argv/logs/compose.
  Compose mounts secret files read-only and sets wrapper/env manifest paths;
  agent configs are updated in place preserving bind-mount inodes. CLI infers
  `docker`/`ssh` from `spec.runtime.adapter` when `--adapter` is omitted. Both
  adapters resolve per-bot/shared secret sources from `--secrets-dir` and
  compare hash-only fingerprints for rotation.
- **The Docker image publishes from `main` only.** `.github/workflows/ghcr-publish.yml`
  builds `linux/amd64` + `linux/arm64`, pushes `ghcr.io/charterfold/charterfold`
  with `latest`, `main` and `sha-<short>` tags, and attaches provenance using
  only `GITHUB_TOKEN` — never publish on pull requests or with a PAT. Keep the
  runtime image non-root and secret-free; folds mount at `/fold`, state
  defaults to `/state` (`CHARTERFOLD_STATE_DIR`). The multi-stage Dockerfile
  builds console assets and includes core/cli/server; its Node entrypoint
  preserves all CLI commands and adds `server` mode serving `/api/*` + the
  built console. New GHCR packages start private; the author flips visibility
  to Public once.

## Testing

- Node built-in `node --test` with `.ts` fixtures where possible; pure functions
  first (spec parsing, fold discovery, path confinement, cron checks).
- Every change to `packages/` runs `npm run typecheck` and `npm test` before
  commit. Site changes also run `npm run build`.

## Left undone

Deferrals and accepted limitations belong in a `left-undone` issue, linked from
`docs/SPEC.md` or the nearest doc. Non-goals are decisions, not gaps: keep them
in `docs/SPEC.md`.
