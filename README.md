![Charterfold — Provision, prompt, and watch your bot flock.](brand/charterfold-readme-banner.png)

# Charterfold

> Provision, prompt, and watch your bot flock.

Charterfold is a self-hosted control plane for always-on agent bots: declarative
provisioning, versioned prompt and model governance, and operations monitoring
built for long-running bots rather than one-off agents.

**Status: pre-alpha.** The site, [design brief](docs/SPEC.md), fold validation
CLI, `plan`/`apply` with the `local` reference adapter, per-bot/shared secrets
with hash-only rotation, default/per-bot MCP server config (`npx`/`uvx` in bot
containers, secret env refs), model policy resolution, prompt diff/restore/history
and manual model/prompt editing with review, backups, and history, console/API/CLI/MCP
new-bot provisioning with charter and per-bot `0600` key files, workload-agnostic
identity/capabilities/per-bot MCP selection, the **Library** page (CLI capability
catalog, MCP presets, and shared skills with per-bot read-only/read-write grants),
workload templates (`open-source-contributor`, `forgejo-contributor`,
`daily-digest-emailer`, `generic-scheduled-bot`), the review-gated prompt agent
(inspect/rewrite per bot with streaming progress, editable proposals, cancel/max
tokens and secret-free run logs; CLI/API/console), watch checks with live Orca
signals and dry-run/optional webhook alerts, the HTTP API + React console, live
Orca/Docker/SSH adapters, the official Docker image, and the official Charterfold
MCP server (`@charterfold/mcp` / Docker, read-only tools by default with opt-in
confirm-gated mutations) are live; prompt evals, browser UI tests, and opt-in
shared todo/memory MCP servers are next. Watch the repo or open an issue.

- Site: <https://charterfold.dev>
- Issues: <https://github.com/charterfold/charterfold/issues>
- License: [MIT](LICENSE)

## The wedge

Most tooling covers one slice: agent runtimes (OpenClaw, Hermes, Orca),
deployment dashboards, prompt evaluation/observability, or enterprise
governance. Charterfold sits at the operations layer for **self-hosted,
always-on bots**:

1. **Provision** — declare a bot once; plan and apply its container, state,
   port, schedules and `0600` secret files.
2. **Prompt** — keep each bot's `SOUL.md` charter and scheduled-job prompts
   versioned, reviewed and aligned; change the shared model policy from one
   place; use the review-gated prompt agent for bulk rewrites.
3. **Watch** — liveness, run history and stale-run detection, model/key
   consistency, secret modes, and charter ↔ job-prompt drift, with alerts.

## Principles

- Self-hosted by default; runs on your machines.
- Bring your own provider keys/subscriptions; no shared vendor key.
- Review before apply: prompt/model changes are diffed, backed up, explicit.
- Runtime-agnostic through adapters (local, Orca, Docker/SSH).
- Drift between desired state (Git) and live state is a first-class signal.
- Not a hosted SaaS, not a model gateway, not an agent framework.

## How it fits together

Each bot in a fold gets its own Docker container. Charterfold declares and
reconciles them all; inside each container Orca schedules the work and OpenCode
runs it with the bot's own key at an external provider. One bot, end to end:

![One bot's harness layers: Charterfold reconciles a dedicated Docker container running Orca and OpenCode; Orca starts each OpenCode run, OpenCode calls an external provider and model with the bot's own key, and the operator's local Orca pairs with the bot's Orca server.](brand/charterfold-harness-one-bot.png)

The same stack repeats once per bot in the fold — one container, one Orca
runtime, one OpenCode harness and one key each, reconciled from one Charterfold
and paired to one operator's local Orca:

![Multi-bot fold: one Charterfold fold for examplebot, secondbot and thirdbot reconciles three dedicated Docker containers, each running its own Orca runtime and OpenCode harness with its own key, port and state; the operator's local Orca pairs with every bot's Orca server and every OpenCode calls an external provider and model with that bot's own key.](brand/charterfold-harness-multibot.png)

## Development

Requires Node 26+. The repo is an npm workspace: `packages/core`
(`@charterfold/core`) holds the spec schema, fold loader and validation;
`packages/cli` (`charterfold`) is the CLI; `packages/mcp` (`@charterfold/mcp`)
is the official MCP server; `site/` is the landing/docs site.
The design brief and contracts live in [`docs/SPEC.md`](docs/SPEC.md); the
[provisioning gap analysis](docs/PROVISIONING-GAP.md) records coverage and the
remaining gaps for containerized bot provisioning.

```sh
npm install
npm run dev        # API + console in parallel (fold: examples/localbot, state: .charterfold/state)
npm run dev:docs   # landing/docs site only
npm run dev:console # console only (API server must run separately)
npm test
npm run typecheck
npm run build

# Validate the fictional example folds (or any fold directory)
npm run charterfold -- validate examples/examplebot
npm run charterfold -- validate examples/localbot --json

# Scaffold a workload template (GitHub, Forgejo, digest/emailer, or blank bot)
npm run charterfold -- init /tmp/charterfold-new --template generic-scheduled-bot

# List bots with effective model policy and source
npm run charterfold -- list examples/localbot --json

# Read-only plan and explicit apply with the local reference adapter
npm run charterfold -- plan examples/localbot --adapter local --state /tmp/charterfold-state
npm run charterfold -- apply examples/localbot --adapter local --state /tmp/charterfold-state --json

# Inspect prompt drift, restore a backup, and view change history
npm run charterfold -- prompt diff examples/localbot --state /tmp/charterfold-state
npm run charterfold -- prompt restore --state /tmp/charterfold-state --bot localbot
npm run charterfold -- history --state /tmp/charterfold-state

# Review-gated prompt agent (inspect or propose rewrites; writes only with --confirm)
# Requires OPENROUTER_API_KEY or CHARTERFOLD_OPENROUTER_API_KEY in the environment.
npm run charterfold -- prompt rewrite examples/localbot --mode inspect --instruction "Audit all prompts" --json
npm run charterfold -- prompt rewrite examples/localbot --instruction "Tighten and clarify" --confirm --state /tmp/charterfold-state --json

# Watch checks (liveness/model/keys/runs/drift); alerts are dry-run by default
npm run charterfold -- status examples/localbot --state /tmp/charterfold-state --json
npm run charterfold -- watch examples/localbot --state /tmp/charterfold-state

# Redacted secret metadata/fingerprints (values never printed)
npm run charterfold -- secrets examples/localbot --state /tmp/charterfold-state --secrets-dir /path/to/secrets

# Restart a container-backed bot in place (explicit confirmation; Orca/Docker/SSH)
npm run charterfold -- restart /path/to/fold --state /path/to/state --bot examplebot --confirm --json

# Preview/confirm removing a bot: fold state, live container, and per-bot secret files
# (--keep-runtime / --keep-secrets opt out of either; fold files are backed up first)
npm run charterfold -- remove /path/to/fold --state /path/to/state --secrets-dir /path/to/secrets --bot examplebot --preview --json
npm run charterfold -- remove /path/to/fold --state /path/to/state --secrets-dir /path/to/secrets --bot examplebot --confirm --json

# Orca runtime status/preview/update (manifest under --runtime-root; update is confirm-gated)
npm run charterfold -- runtime status /path/to/fold --runtime-root /path/to/runtime --json
npm run charterfold -- runtime preview /path/to/fold --runtime-root /path/to/runtime --target-version 1.4.329 --json
npm run charterfold -- runtime update /path/to/fold --runtime-root /path/to/runtime --state /path/to/state --target-version 1.4.329 --confirm --json
```

Bot provisioning is transactional: secret source files, spec/charter and skill
grants are written with rollback (spec and `skills.yaml` are written after
secrets), the `provision` history entry is appended last, and any write failure
returns an actionable error naming the failing relative path so the same bot
name can be retried. Preview warns when `<secretsDir>/bots/<bot>` is not writable.

Removing a bot is review-first and confirm-gated: the preview lists fold files
and backups, skill grants to drop from `skills.yaml`, the live container/runtime
that will be removed through the active adapter, and per-bot secret source
paths under `<secretsDir>/bots/<bot>/` (never values; shared secrets and other
bots are untouched). Fold files are backed up under `<state>/fold-backups/`;
history records a hash-only `remove-bot` entry (`files`, `fileHashes`,
`skillGrants`, `removedSecrets`, `runtimeRemoved`). Orca removes a dedicated
single-bot container with `docker rm -f` and refuses shared/multi-bot
containers.

Secrets are per-bot by default and sourced outside the fold under
`<secretsDir>/bots/<bot>/<name>`; shared secrets require an explicit
`secrets.yaml` (`shared: [{ name, allowBots }]`) and source at
`<secretsDir>/shared/<name>`. `plan`/`apply` compare SHA-256 fingerprints to
detect rotation and report `write-secret` update without ever exposing values;
`secrets` shows names, scope, presence/status and fingerprints only.

Runtime provisioning fields (`runtime.image` recipe + override, `container`,
`ports`, `volumes`, non-secret `env`, and `secretBindings` for injected
credentials) are validated and exposed in `list`/API/console. The Docker/SSH
adapter generates and applies per-bot Compose runtime directories (including
secret bindings and in-place agent config); the Orca adapter also turns a
missing or drifted declared `runtime` into a confirm-gated `update-container`
provisioning action: host bind directories, seed-only single-file mounts
(`opencode.json`), thin per-bot image build from `templates/runtime`, labeled
container start with declared fields/ports/volumes/env, and `0600` read-only
secret mounts with env/wrapper manifest wiring (secret values never enter
Dockerfiles, Compose, argv, logs, backups, history or errors). It manages
existing Orca containers/automations/config on the host, reports runtime drift,
rolls back failed provisioning, and reports owner-only Orca UI steps (pairing,
bot card, home chat, avatar) as pending actions. Secrets are supplied from
`--secrets-dir` for materialization and stay redacted everywhere. The local
reference adapter warns and ignores provisioning fields
(`runtime.local-ignored`). Generic secret-free wrapper templates live in
[`templates/runtime/`](templates/runtime/README.md).

Scheduled jobs accept optional `timezone`, `agent`, `model`/`effort` overrides,
`runsIn`, shell-free `precheck`, and `enabled`; effective job model/source is
shown in `list`/API/console, and plan performs per-job create/update/remove
actions independently of bot actions. Independent per-job CRUD is available in
the CLI (`charterfold jobs ...`), API (`/api/job*`), and console.

MCP servers are opt-in via `mcp.yaml` defaults and per-bot `mcp.servers`
overrides/additions/disables (`enabled: false`). Use shell-free `command` +
`args` arrays (`npx -y <package> ...` or `uvx <package> ...`); these commands
run inside each bot's container at runtime and are never executed by
`validate`/`plan`/`apply` on the host. `env` values must be
`{secret: <name>}` (declared in that bot's `runtime.secrets`) or `{value: ...}`;
effective config is visible in `charterfold list`, `/api/fold`, the console,
and `plan` renders changes as `update-mcp` actions.

The console **Library** page manages three shared resource types, all opt-in per
bot:

- **CLI tools** — built-in capability profiles (`github-cli`, `git`,
  `node` with `node@<major>` version selection, `curl`, `playwright-cli`,
  `document-tools`, `python-tools`, `skills`) plus custom
  `capabilities.yaml` entries with declarative apt/npm/pip package lists.
- **MCP presets** — `mcp.yaml` servers with command/args/env and usage counts;
  secret references show as “fill on bot” placeholders, never secret values.
- **Skills** — `skills.yaml` + `skills/<name>/SKILL.md` bundles with per-bot
  read-only/read-write grants. New-bot provisioning and the bot detail
  **Library access** tab edit the same grants. Docker/SSH mounts granted skills
  at `/home/node/.agents/skills/<skill>`; Orca copies them into the container.
  Plan/apply emit `update-skills` and verify reports skill drift.

Library edits are confirm-gated, back up under `<state>/fold-backups/`, and
record hash-only `edit-capabilities`, `edit-mcp`, and `edit-skills` history.

`validate` exits `0` when valid (warnings allowed), `1` on validation errors,
and `2` on usage or unreadable-input errors. `plan` is read-only; `apply` backs
up state/prompt files before writing and copies declared secret files as `0600`
inside `0700` directories from `--secrets-dir`, never printing secret values.
The local adapter is the reference adapter for v0. The Orca adapter talks to
the live `orca-ide` container CLI (observed shape at Orca `1.4.293`: `bot list`,
`automations list/show/edit/create/remove`, `agent models`, host-bind-mounted
`opencode.json`/`SOUL.md`, and inline automation prompts); see
[`docs/SPEC.md`](docs/SPEC.md#orca-runtime-adapter). The Docker/SSH adapter
targets generated runtime directories over SSH and Compose. Per-bot/shared
secrets support fingerprint-based rotation planning/apply without exposing
values. Live Orca `status`/`watch` runs derive health/container/automation/
owner/model signals from adapter inspection (merged with optional
`<state>/signals.json` overrides); provider failures degrade to warnings.

Bots are declared in `bots/<name>.yaml` with Markdown prompts under the fold
root and a shared `model-policy.yaml` (`modelPolicy: shared` with optional
`shared.effort`, plus optional per-bot `{ model, effort }` exceptions and job
overrides); the v0 schema, CLI JSON shapes, watch checks,
and schema rules are documented in [`docs/SPEC.md`](docs/SPEC.md). For the local
reference adapter, optional `<state>/watch.json` supplies liveness/model/key/run
fixtures; the file is sanitized to names/statuses only and never exposes secret
values.

## Docker

The official image is published to GitHub Container Registry on every push to
`main` and on `v*` tags as a multi-arch (`linux/amd64`, `linux/arm64`) image
with provenance attestation: `ghcr.io/charterfold/charterfold:main` (also
`:latest`; commit tags use `sha-<short>`). The container runs as an unprivileged
`node` user, expects folds mounted at `/fold`, uses `/state` as the default
`CHARTERFOLD_STATE_DIR`, and ships no secrets. The entrypoint keeps the CLI
commands and adds a `server` mode that serves the API and built console.

```sh
# Validate a fold (read-only)
docker run --rm -v "$PWD/examples/localbot:/fold:ro" \
  ghcr.io/charterfold/charterfold:main validate /fold

# Plan and apply against a persistent state volume
docker run --rm -v "$PWD/examples/localbot:/fold:ro" \
  -v charterfold-state:/state \
  ghcr.io/charterfold/charterfold:main plan /fold

docker run --rm -v "$PWD/examples/localbot:/fold:ro" \
  -v charterfold-state:/state \
  ghcr.io/charterfold/charterfold:main apply /fold

# With declared secrets, mount the source tree read-only:
#   /secrets/bots/<bot>/<name> for per-bot, /secrets/shared/<name> for shared
docker run --rm -v /path/to/fold:/fold:ro \
  -v charterfold-state:/state -v /path/to/secrets:/secrets:ro \
  ghcr.io/charterfold/charterfold:main apply /fold --secrets-dir /secrets

# Console + HTTP API (published on host loopback; optional bearer token, no multi-user RBAC)
docker run --rm -p 127.0.0.1:8787:8787 \
  -v "$PWD/examples/localbot:/fold:ro" \
  -v charterfold-state:/state \
  ghcr.io/charterfold/charterfold:main server --fold /fold --host 0.0.0.0 --port 8787
# open http://127.0.0.1:8787

# Official MCP server over stdio (read-only tools by default; add --enable-mutations for confirm-gated writes)
docker run -i --rm \
  -v "$PWD/examples/localbot:/fold" \
  -v charterfold-state:/state \
  ghcr.io/charterfold/charterfold-mcp:main --fold /fold --state /state
```

The `server` command serves `/api/*` and the built console; keep the published
port on host loopback or put your own authenticated reverse proxy in front. For
token-gated access inside the container, mount a token file read-only and pass
`--token-file /run/secrets/charterfold-token` (or set `CHARTERFOLD_API_TOKEN`).
The server selects an adapter explicitly with `--adapter local|orca|docker|ssh`
or infers it when every bot in the fold shares one `runtime.adapter`; live
adapters need their runtime CLI/tools available where the server runs (for
example the Docker CLI for `orca`/`docker`/`ssh`). The image itself carries no
runtime socket or secrets. On the first publish, the new GHCR package starts
private — open the package page on GitHub → Package settings → Change
visibility → Public (a one-time author step).

Local build:

```sh
npm run docker:build
docker run --rm -v "$PWD/examples/localbot:/fold:ro" \
  ghcr.io/charterfold/charterfold:local validate /fold
```

## Console and API

The self-hosted console (`packages/console`) talks to the JSON API
(`packages/server`) on the same core domain model. The server binds `127.0.0.1`
by default; multi-user RBAC/OAuth is out of scope for v0. For LAN/tunnel
exposure, set an optional bearer token with `CHARTERFOLD_API_TOKEN` or
`--token-file <path>` (prefer these over putting secrets in argv): all `/api/*`
routes except the minimal unauthenticated `GET /api/health` probe then require
`Authorization: Bearer <token>`, while the static console stays loadable and
prompts for the token (session-only by default, with an explicit "Remember on
this device" option that persists per browser profile in `localStorage`;
`Forget token` clears both stores). API responses never return secret values;
`POST /api/apply` requires an explicit `{"confirm": true}` body.

```sh
npm run build   # builds the site and the console

# API + console dev servers in parallel (Vite proxies /api to the API server)
npm run dev

# Optional token gate for exposed server mode (env or 0600 file; no argv token)
# CHARTERFOLD_API_TOKEN=... npm run server -- --fold examples/localbot --state /tmp/charterfold-state
# npm run server -- --fold examples/localbot --state /tmp/charterfold-state --token-file /path/to/token

# Individual processes or production-like built console
npm run server -- --fold examples/localbot --state /tmp/charterfold-state --port 8787
npm run dev:console

# Serve a live Orca fold (adapter inferred from spec.runtime.adapter; --adapter orca also works)
npm run server -- --fold /path/to/fold --state /path/to/state --port 8787

# Enable native Orca runtime version updates from the console/API
npm run server -- --fold /path/to/fold --state /path/to/state --runtime-root /path/to/runtime --port 8787

# Landing/docs site
npm run dev:docs
```

`npm run dev` serves the API on `http://127.0.0.1:8787` and the console Vite dev
server (usually `http://localhost:5173`), defaulting to `examples/localbot` and
`.charterfold/state`; override with `--fold`, `--state`, or env vars
`CHARTERFOLD_DEV_FOLD`, `CHARTERFOLD_DEV_STATE`, `CHARTERFOLD_DEV_SECRETS_DIR`.
Extra arguments passed to `npm run dev -- ...` go to the API server. The API is
loopback-first and has no multi-user RBAC in v0; optionally protect it with the
bearer token described above and keep exposed instances behind your own
authenticated reverse proxy.

API endpoints: `GET /api/health`, `/api/models`, `/api/fold`, `/api/validate`,
`/api/history`, `/api/plan`, `/api/prompts`, `/api/watch`, `/api/secrets`,
`/api/jobs`, `/api/job`, `GET /api/prompt`, `POST /api/prompt/preview`,
`POST /api/prompt/edit`, `POST /api/prompt/restore`, `POST /api/prompt/rewrite`,
`POST /api/prompt/rewrite/stream`, `POST /api/prompt/rewrite/apply`,
`GET/POST /api/adopt`, `POST /api/job/*`, `POST /api/policy`,
`GET/POST /api/capabilities`, `GET/POST /api/mcp-presets`, `GET/POST /api/skills`,
`GET /api/templates`, `POST /api/provision/preview`, `POST /api/provision`,
`GET /api/bot/config`, `POST /api/bot/config/preview`, `POST /api/bot/config`,
`GET/POST /api/bot/restart` (explicit confirmation), `POST /api/bot/remove/preview`,
`POST /api/bot/remove` (confirm-gated; optional `removeRuntime`/`removeSecrets`,
default true), `GET /api/orca-runtime`, `POST /api/orca-runtime/preview`,
`POST /api/orca-runtime/update` (confirm-gated, with rollback and
`update-orca-runtime` history), and `POST /api/apply`.
Provision write failures return `400` with an actionable `error` naming the
failing relative path (not a generic 500) and roll back partial state; the
console displays the server's message. Bot config edits are previewable,
confirm-gated, backed up, and recorded as hash-only `edit-config` history;
secret values are write-only and written as `0600` files. The console bot detail
panel's **Restart container** action warns before restarting a live container,
records secret-free `restart-container` history, and shows
disabled/in-progress/success/error states without changing desired state. The
Summary tab's **Danger zone** offers **Remove bot**: a preview/confirm modal
lists fold files/backups, skill grants, live container/runtime and per-bot
secret sources, with checked-by-default **Live container** and **Per-bot secret
source files** toggles, loading/preview-error/remove-error/success states
(server error shown verbatim), and a refreshed fold after removal. `/api/models` returns the live
sanitized model catalog with supported efforts and defaults (or `models: []`
plus a clear `error` when unavailable); the console uses it for shared
model/effort selects, and `/api/policy` rejects unknown models or unsupported
efforts with `400` when the catalog is available. Manual policy/prompt/job edits
save desired state atomically, back up old files under
`<state>/fold-backups/<timestamp>/`, and append `edit-model`/`edit-prompt`/
`edit-job` entries to `history.jsonl` (actor/time/file/SHA-256 only; no prompt
contents or secrets). The prompt agent (`/api/prompt/rewrite*`) supports
inspect and rewrite modes, one provider call per bot across selected targets,
streaming NDJSON progress/cancellation, optional `maxTokens`, and secret-free
run logs under `<state>/rewrite-runs/` (`0600`, latest 50). Configure its
OpenRouter key with `CHARTERFOLD_OPENROUTER_KEY_FILE` (a `0600` key file path,
read per request) or `CHARTERFOLD_OPENROUTER_API_KEY` / `OPENROUTER_API_KEY`
(and optional `CHARTERFOLD_OPENROUTER_ENDPOINT`), never in argv/fold files.
The console is a focused four-view workspace: **Fold** (compact rows, shared
model/effort policy strip, an on-demand detail drawer/sheet with Summary,
Config, and Library access tabs, plus the New bot provisioning wizard),
**Edit config** in the bot detail drawer (identity/forge, runtime adapter and
capabilities, MCP preset overrides, key add/rotate, shared skill grants, model
policy, review diff, backups/history), **Library** (CLI tools, MCP presets, and
shared skills with grants and states),
**Prompts**
(searchable prompt tree with a focused Edit/Diff editor and review-gated save,
plus the review-gated prompt-agent panel for inspect/rewrite runs with per-bot
cards, target tabs, starter presets, editable proposals/diffs, cancel and
per-target/apply-all confirmation), and **Review** (plan changes and watch
health together with collapsed no-op bots and an explicit confirm-apply footer).
It uses a desktop sidebar and mobile bottom navigation, shows redacted secret
metadata/fingerprints, and keeps the Charterfold brand tokens responsive on
desktop and mobile widths. The published Docker image also serves the
console/API via its `server` mode (see Docker above); browser-level console
tests are tracked in [#16](https://github.com/charterfold/charterfold/issues/16).

## MCP server

The official MCP server (`packages/mcp`, `@charterfold/mcp`) exposes the same
core domain model over the Model Context Protocol, with a published multi-arch
Docker image `ghcr.io/charterfold/charterfold-mcp` (stdio by default, non-root,
no secrets baked). Read-only tools cover validate/fold summary/list, effective
model/MCP/runtime/secrets metadata, plan, models, prompt read/diff/rewrite
preview, job list/get/preview, history, watch/status, secrets metadata,
capability catalog, MCP presets, workload templates, shared skills, bot config
get/preview, provisioning preview, bot remove preview and adoption preview.
Mutating tools (apply, shared model edit, prompt edit/restore, rewrite apply,
adopt, job create/update/delete, capability save, MCP preset save, skill save,
bot config update, bot provisioning, bot restart and bot removal) are omitted
from `tools/list` unless explicitly opted in, and every call also requires
`confirm: true`; mutations keep backups, hash-only history and secret redaction.

```sh
# Local fold mode over stdio (default); add --enable-mutations to opt into writes
npm run mcp -- --fold examples/localbot --state /tmp/charterfold-state

# Remote API mode against a running server (token from env or 0600 file, never argv)
CHARTERFOLD_API_URL=http://127.0.0.1:8787 CHARTERFOLD_API_TOKEN=... \
  npm run mcp

# Optional Streamable HTTP transport on loopback with optional bearer auth
npm run mcp -- --fold examples/localbot --state /tmp/charterfold-state \
  --http-port 8790 --http-token-file /path/to/token
```

MCP client config examples (`npx` and Docker) and the tool/auth boundary are in
[`packages/mcp/README.md`](packages/mcp/README.md). `npx @charterfold/mcp ...`
uses the workspace package once published to npm via
`.github/workflows/npm-publish.yml` (trusted publishing on `v*` tags; the author
bootstraps and trusts both `@charterfold/core` and `@charterfold/mcp` first).
The Docker image is published from `main`/`v*` tags alongside the main image,
and new GHCR packages start private until the author flips visibility.
`npm run pack:release` compiles `@charterfold/core` and `@charterfold/mcp` to
JavaScript (`dist/`) and packs publish-ready tarballs for the release workflow.

## Site

The landing/docs site is a React + TypeScript + Vite app in [`site/`](site/).
GitHub Actions builds it and deploys it to GitHub Pages on pushes to `main`.

```sh
npm install
npm run dev:docs   # local docs/site dev server
npm run typecheck
npm run build      # writes dist/ (site + console)
```

`site/public/CNAME` contains `charterfold.dev`. Cloudflare DNS points the apex
at GitHub Pages (DNS-only records) and `www` at `charterfold.github.io`:

| Type | Name | Value |
|---|---|---|
| A | `@` | `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153` |
| AAAA | `@` | `2606:50c0:8000::153`, `2606:50c0:8001::153`, `2606:50c0:8002::153`, `2606:50c0:8003::153` |
| CNAME | `www` | `charterfold.github.io` |

Use DNS-only (unproxied) records for GitHub Pages unless you have a reason to
proxy.

### Brand mark

The favicon is the Penpot-exported Charterfold mark, copied unchanged to
[`site/public/favicon.svg`](site/public/favicon.svg). Full-size exports live in
[`brand/charterfold-mark.svg`](brand/charterfold-mark.svg) and
[`brand/charterfold-mark-512.png`](brand/charterfold-mark-512.png).

Social and README exports (1280×640 social card and 1280×400 banner):

- [`brand/charterfold-social-card.png`](brand/charterfold-social-card.png) — 1280×640
  GitHub social preview image (Settings → Social preview → upload this PNG);
  also kept as [`brand/charterfold-social-card.svg`](brand/charterfold-social-card.svg).
- [`brand/charterfold-readme-banner.png`](brand/charterfold-readme-banner.png) — 1280×400
  README banner at the top of this file; also kept as
  [`brand/charterfold-readme-banner.svg`](brand/charterfold-readme-banner.svg).

## Repository layout

```
docs/SPEC.md             v0 design brief and contracts
packages/core/           @charterfold/core — spec schema, policy, prompt diff, adapters, watch
packages/cli/            charterfold CLI — validate, list, plan, apply, prompt, jobs, adopt, history, status, watch
packages/server/         @charterfold/server — Node 26 JSON API + static console serving
packages/mcp/            @charterfold/mcp — official MCP server (stdio + optional HTTP, core-backed)
packages/console/        @charterfold/console — React + Vite console (brand tokens, responsive)
examples/examplebot/     Fictional example fold (orca adapter spec)
examples/localbot/       Fictional example fold for the local reference adapter
templates/runtime/       Generic secret-free wrapper/entrypoint templates and opt-in capability profiles
templates/workloads/     Workload templates (GitHub/Forgejo contributor, digest emailer, generic)
scripts/                 Dev runner, release script, runtime-template checks
Dockerfile               Node 26 runtime image (non-root, /state volume default)
Dockerfile.mcp           Node 26 MCP server image (non-root, stdio default, /fold + /state)
.github/workflows/       CI, GHCR publish (main + MCP), and GitHub Pages deploy
site/                    React + Vite landing/docs site
  public/CNAME           GitHub Pages custom domain
  public/favicon.svg     Penpot-exported mark (unchanged)
  src/                   site source
brand/                   Full-size Penpot exports (mark, social card, README banner, harness diagrams)
LICENSE                  MIT
```
