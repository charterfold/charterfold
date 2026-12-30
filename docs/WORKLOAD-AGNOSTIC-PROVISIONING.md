# Workload-agnostic provisioning — order of operations

Status: planned (tracked in
[#51](https://github.com/charterfold/charterfold/issues/51), templates in
[#12](https://github.com/charterfold/charterfold/issues/12)).

Charterfold bots are not all GitHub-attached maintainers. A bot may have no
repo or git identity, use Forgejo or another forge, or need only a subset of
runtime tools and MCP servers. This document fixes the order so each layer can
land without forcing another GitHub-shaped assumption into the next one.

## Principles

- **Optional by default**: repo, forge, git identity, provider keys, MCP
  servers, and runtime tools are optional unless a workload explicitly asks for
  them.
- **Desired state owns capability**: what a bot has installed or mounted is
  declared in the bot spec (or supplied by a workload template), validated and
  planned like any other provisioning field.
- **One layer at a time**: schema first, runtime capability second, provisioning
  surfaces third, templates/presets fourth, then verification and docs. Do not
  hide a missing lower-layer contract behind a console default.
- **Generic public examples only**: `examplebot`, `example/examplebot`,
  `host:worker-1`, documentation IPs; never real homelab names or inventories.

## Order

### 1. Identity schema (forge-neutral, backwards compatible) — implemented

- Decide how a bot declares its git/forge context: optional generic
  forge/host/identity fields alongside the existing `metadata.repo` and
  `metadata.githubIdentity`.
- Keep existing folds valid; document aliases/migration rather than breaking
  `githubIdentity`.
- Validation must accept a bot with no repo, no forge, and no identity.

Exit criteria: existing folds still validate unchanged; new fixtures validate
for GitHub, Forgejo, and no-forge bots.

### 2. Opt-in runtime capabilities — implemented

- Split the runtime recipe/base image into independently selectable
  capabilities: forge CLIs (GitHub CLI, generic git credential wrapper),
  browser automation (`playwright-cli`), git/node/curl, document tools, Python
  tooling, and skills.
- Remove the assumption that every bot inherits `gh`, git, curl, or browser
  libraries by default; a capability a bot does not request is not installed or mounted.
- Keep capability names in desired state (through the existing tool-profile /
  `runtime.image.override.tools` model, or a documented successor) so plan,
  apply, list, and drift can report them.

Exit criteria: a no-forge bot can plan without `gh`, and capability changes
appear as deterministic desired-state drift without container recreation unless
the image genuinely changes.

### 3. Workload-neutral provisioning surfaces — implemented

- Update core provisioning, HTTP API, CLI, and MCP tools so no GitHub-specific
  charter template, key rows, identity labels, or bindings are seeded by
  default.
- Allow per-bot MCP server selection (inherit defaults or add/disable per-bot
  servers) with secret refs by name only; expose the same selection in the
  console new-bot flow.
- Key bindings are generic: a bot can request a model key, a forge token
  (`gh`/`git`/`gh-git`), an SSH deploy key, or no keys at all.
- Secret values stay in write-only request fields; previews, plans, history,
  logs, and console state expose names and SHA-256 fingerprints only.

Exit criteria: preview/confirm round trips for GitHub, Forgejo, and no-forge
bots; a bot with no MCP servers and no git tools provisions cleanly.

### 4. Workload templates and presets — implemented

- Implement/extend [#12](https://github.com/charterfold/charterfold/issues/12)
  so a template declares the workload: optional identity/repo/forge, required
  runtime capabilities, suggested MCP servers and their key bindings, charter
  and job prompts, and which fields the operator still needs to supply.
- Start with at least: GitHub open-source contributor, Forgejo contributor,
  daily digest/emailer (no repo/forge), and a blank generic scheduled bot.
- The console new-bot flow offers template selection plus wiring for `init`
  (CLI), API, and MCP. Templates must never embed secret values.

Exit criteria: every shipped template validates and plans with fictional
fixtures; the blank bot carries no GitHub defaults.

### 5. Drift, verification, and documentation — implemented

- Surface capability and MCP selection in `list`, `plan`, `verify`, watch
  findings, and API/console metadata as names/statuses only.
- Add fixtures/tests for GitHub, Forgejo, no-forge/no-tools, and no-MCP bots;
  browser/console checks stay offline with temp fixtures.
- Update `docs/SPEC.md`, README, and site docs with the final field names and
  the capability/template relationship; link this order from #51 and #12.

Exit criteria: full typecheck/test/build green; docs describe the final
workload-agnostic contract with no private inventory leakage.

## Relationship to other issues

- [#50](https://github.com/charterfold/charterfold/issues/50): initial new-bot
  provisioning flow; steps above generalize its defaults.
- [#12](https://github.com/charterfold/charterfold/issues/12): workload
  templates consume the capabilities and identity fields from steps 1–3.
- [#32](https://github.com/charterfold/charterfold/issues/32): shared skill
  store is one runtime capability with per-bot access, not a provisioning
  prerequisite.
- [#17](https://github.com/charterfold/charterfold/issues/17) /
  [#18](https://github.com/charterfold/charterfold/issues/18): specific shared
  MCP services selectable per bot once step 3 exposes MCP selection.
- [#23](https://github.com/charterfold/charterfold/issues/23) /
  [#24](https://github.com/charterfold/charterfold/issues/24) / #29: existing
  runtime schema, secret bindings, and image recipes this builds on.
