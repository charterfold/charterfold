# Provisioning coverage and remaining gaps (v0)

**Status:** coverage record. Provisioning, secrets, MCP, agent-config,
job-automation, adoption, live adapters, workload templates, the Library
(CLI capabilities, MCP presets, shared skills), new-bot provisioning and the
official MCP server have landed; the remaining gaps are listed below and
tracked in GitHub issues. The [design brief](SPEC.md) is the contract source of
truth.

## What is implemented

- **Runtime provisioning schema** (`runtime.image` recipe/override, non-root
  `container` policy, ports with Orca bind/parity checks, volumes, non-secret
  `env`, shell-free commands) — validated and exposed in CLI/API/console (#23).
- **Secret injection bindings** (`env-at-startup`, `gh`/`git` wrappers,
  `ssh-deploy-key` with declared known-hosts secret), source layout under
  `<secretsDir>/bots/<bot>/<name>` / `<secretsDir>/shared/<name>`, `0600`/`0700`
  handling, hash-only rotation planning/apply, and redacted status (#20, #24).
- **Scheduled job automations** — timezone, agent, model/effort overrides,
  `runsIn`, shell-free precheck, enabled, independent per-job CRUD and per-job
  plan actions (#25, #30).
- **Deterministic agent config rendering** (`opencode`/`generic`) with
  `{secret:<name>}` placeholders, in-place bind-mount-safe writes preserving
  inode/mode and preserving unknown `opencode.json` keys, MCP defaults/per-bot
  overrides and secret env refs (#19, #26).
- **Live adapters** — Orca (`orca-ide` container CLI inspection, automation
  CRUD, shared model/effort propagation, host-side `opencode.json` merge,
  in-container `SOUL.md` writes, owner-action reporting, catalog validation,
  confirm-gated container provisioning from `runtime` with host tree, thin
  per-bot image build, Compose/container start, read-only secret mounts, drift,
  rollback and owner handoff) (#8, #9, #70) and Docker/SSH (generated per-bot
  runtime dirs, Compose, secret bindings, in-place agent config, rsync +
  `docker compose` over an injected runner) (#9).
- **Runtime image recipes and toolchains** — pinned `recipe.yaml`, generic
  base Dockerfile and thin per-bot derivation, optional opt-in capabilities
  (`github-cli`, `git`, `node` with version selection, `curl`,
  `playwright-cli`, `document-tools`, `python-tools`, `skills`), generic
  secret-free wrappers/entrypoint under `templates/runtime/` (#29).
- **Capabilities Library** — built-in + custom `capabilities.yaml` catalog,
  per-bot opt-in tool selection, confirm-gated save/backup/history, API and
  MCP tools (#52).
- **MCP presets** — Library tab over `mcp.yaml`, secret placeholders
  (names only), usage counts, confirm-gated save/backup/history and MCP tools.
- **Workload templates** — validated `open-source-contributor`,
  `forgejo-contributor`, `daily-digest-emailer`, and
  `generic-scheduled-bot` templates with `charterfold init`,
  `GET /api/templates`, console template picker and MCP list (#12).
- **New-bot provisioning** — forge-neutral metadata, runtime capabilities,
  per-bot MCP server selection, skill grants and per-bot `0600` key files via
  console/API/CLI/MCP with preview/confirm and hash-only history (#50, #51).
- **Shared skills library** — `skills.yaml` + `skills/<name>/SKILL.md` bundles,
  per-bot read-only/read-write grants, console Library/New bot/Bot detail flows,
  API/MCP tools, and plan/apply/drift `update-skills` plus Docker/SSH and Orca
  runtime materialization (#32).
- **Official MCP server** — `@charterfold/mcp` published via trusted npm
  publishing with provenance, multi-arch GHCR image, read-only tools by default
  with opt-in confirm-gated mutations (#31).
- **Adoption/import** — read-only snapshot adoption preview, confirm/
  override-gated fold import with backups/history, path/symlink/MEMORY refusal,
  zero-change plan convergence, and live Orca rehearsal coverage (#28, #39).
- **Watch signals** — pure deterministic checks over a sanitized contract;
  local `watch.json`, Docker/SSH `signals.json` fixtures, and live Orca-derived
  signals (liveness, container/isolation/mounts, owner, automations, model
  catalog/agent-config model) merged with optional fixture overrides, degrading
  to warnings on failure (#27, #43).
- **Prompt governance** — shared model/effort policy, prompt diff/restore/
  history, confirm-gated model/prompt/job editing, and the review-gated prompt
  agent with inspect/rewrite modes, per-bot batching, streaming progress,
  cancellation, max output tokens, editable proposals, secret-free run logs and
  confirm-gated apply (#13, #21, #42).
- **Console + API + Docker image** — Node 26 JSON API, optional bearer-token
  auth with console token prompt/persistence, focused Fold/Prompts/Review
  console shell, and a non-root multi-arch GHCR image with `server` mode
  (#6, #15, #22, #40, #41).

## Remaining gaps

| Area | Current state | Next step |
|---|---|---|
| Recipe image materialization | Docker/SSH Compose references the declared image reference; the adapter does not build/pull base or per-bot recipe images itself | Document/implement an image build/pull step where needed; targets remain explicit |
| Orca owner-only bot UI steps | Orca adapter provisions the container, image, host tree and read-only secret mounts from `runtime`; pairing the environment, accepting/creating the bot card, home chat and avatar stay owner-only Orca UI actions | Keep those owner actions explicit and pending; live watch signals do not claim key presence until the bot exists |
| Docker/SSH live watch signals | Adapter reads optional `<state>/signals.json` fixture rather than host-side container inspection | Add live runner-derived signals if needed; sanitize and degrade to warnings |
| Orca run history / key presence | Inspection does not expose run telemetry or secret-file/key presence | Remains fixture/external signal; non-goal unless an operator needs it |
| Prompt evaluation / smoke runs | Deterministic validation/diffs/rewrites exist; no eval runtime | [#14](https://github.com/charterfold/charterfold/issues/14) |
| Browser-level UI tests | Console unit tests for token storage/API client plus API tests; no Playwright suite/screenshots in CI | [#16](https://github.com/charterfold/charterfold/issues/16) |
| Opt-in shared MCP servers | MCP config/presets validate and inject servers, but no bundled shared todo/memory server | [#17](https://github.com/charterfold/charterfold/issues/17), [#18](https://github.com/charterfold/charterfold/issues/18) |

## Reference deployment shape (abstracted)

Charterfold targets production always-on bot deployments of this shape, using
generic placeholders only:

- **One dedicated container per bot**, with its own identity, state directory,
  port, secrets and credentials.
- **Pinned runtime image** built from checksum-verified runtime/agent/CLI pins,
  with common tools and process inspection; opt-in per-bot capability profiles
  (including Playwright browser automation); thin per-bot derivations replace
  only wrappers and entrypoint.
- **Container policy**: non-root `node` user, restart policy, fixed
  hostname/instance ID, LAN/loopback bind with host/container port parity,
  shared-memory size, memory/swap caps and runtime serve flags.
- **Persistent mounts**: host data directories for config/workspaces/home,
  read-only agent config file, read-only per-bot secret directories, optional
  data/tool/skills mounts; single-file mounts must be written in place.
- **Credential injection**: provider key file read once into the process
  environment; per-bot GitHub token file read on demand by wrapped CLI/git
  helpers; optional SSH deploy key + known-hosts via `GIT_SSH_COMMAND`;
  non-secret environment variables per bot.
- **Orca/agent lifecycle**: one bot identity per container (optional bot-folder
  alias), scheduled automations with cron/timezone/agent/model/effort/run
  mode/precheck/prompt, shared model propagated to `opencode.json` and every
  automation with catalog validation, writable `SOUL.md`/job prompts, bot-owned
  `MEMORY.md` never overwritten, explicit owner-only actions for bot creation,
  avatar and home chat.
- **Operational checks**: container/port checks, secret file modes, isolation,
  owner artifacts, model catalog/automation consistency, run history/stale-run
  checks where signals exist, and prompt drift detection.

The local reference adapter remains the development/test adapter; Docker/SSH
and Orca are the live transports. Prompt evals, browser UI tests, and optional
shared todo/memory MCP servers are the next open stories linked above.
