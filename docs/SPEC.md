# Charterfold — v0 design brief

Charterfold is a self-hosted control plane for always-on agent bots: declarative
provisioning, versioned prompt and model governance, and operations monitoring
built for long-running bots rather than one-off agents.

**Status:** pre-alpha scaffold. Desired-state validation is the first code slice;
adapters and apply are planned (see [Roadmap](#roadmap) and the GitHub issues).

## Vocabulary

| Term | Meaning |
|---|---|
| **Bot** | A named, always-on agent identity: purpose, repo, GitHub identity, runtime and prompts. |
| **Fold** | A managed group of bots on one or more hosts — the flock you tend. A fold is a directory on disk; its ordered `bots/*.yaml` files are the desired state. |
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
- `metadata.repo` and `metadata.githubIdentity` are optional non-empty strings.
- `runtime.adapter` is a required non-empty identifier (`orca`, `docker`, `ssh`,
  …). `runtime.placement` is an optional non-empty string such as `host:worker-1`.
- `modelPolicy` is `shared` or an explicit mapping with a non-empty `model`
  (provider/model string) for a deliberate exception.
- `prompts.charter` is required. `prompts.jobs` is optional; each job needs a
  unique lowercase DNS-style `name`, a 5-field numeric cron `schedule`, and a
  `prompt` path. Cron supports `*`, lists, ranges and `/step`; fields are
  minute `0-59`, hour `0-23`, day-of-month `1-31`, month `1-12`, day-of-week
  `0-7` (0 and 7 are Sunday).
- Prompt paths are relative to the fold root and confined to it: absolute paths,
  `..` escapes, and symlinks resolving outside the fold are rejected. The file
  must exist and be a regular file.
- `monitoring.staleRunMinutes` is an optional positive integer;
  `monitoring.alerts` is an optional list of non-empty strings.

### Fold loading

`loadFold(root)` discovers `bots/*.yaml` and `bots/*.yml` sorted by filename,
parses each spec, resolves prompt references, and returns deterministic
findings. Validation reports **all** findings rather than stopping at the first
error. Finding codes are stable for tests and `--json` consumers. A missing
`bots/` directory is an error (`fold.bots-missing`); an empty one is the warning
`fold.no-bots`. Validation errors leave a spec out of `bots`; prompt
confinement errors leave the bot loaded with a `null` resolved prompt path.

## CLI contract

The unscoped CLI is `charterfold` (package `packages/cli`), built on
`@charterfold/core`. It runs with Node directly from TypeScript source during
development; there is no build step for the CLI itself.

```
charterfold validate [fold] [--json]
```

- `fold` defaults to `.`.
- Exit `0` when there are no errors (warnings allowed), `1` for validation
  errors, `2` for usage or unreadable-input errors.
- Human output prints one line per finding and a summary. `--json` prints
  `{ ok, fold, bots, findings, summary }` with no non-JSON noise on stdout,
  where `bots` is `[{ name, file, adapter, modelPolicy, charter, jobs }]` and
  `summary` is `{ bots, errors, warnings }`.

Planned commands (separate issues):

```
charterfold plan [fold] [--adapter <id>]   # read-only diff against runtime state
charterfold apply [fold]                   # explicit mutation after review
charterfold status [fold]                  # live state + drift summary
charterfold watch [fold]                   # liveness, runs, drift checks
charterfold prompt ...                     # diff/review versioned charters
```

## Adapter boundary (planned)

An adapter owns runtime-specific reads and writes. The core computes desired
state, plans and findings; adapters never decide policy.

```ts
interface Adapter {
  readonly id: string;
  inspect(): Promise<RuntimeSnapshot>;            // read-only, no mutations
  plan(desired: Fold): Promise<PlanAction[]>;     // pure once snapshot is loaded
  apply(plan: PlanAction[]): Promise<ApplyResult>; // explicit, reviewable, backed up
  verify(fold: Fold): Promise<DriftFinding[]>;
}
```

Planned order: `orca` adapter first, then `docker`/`ssh`. A plan must never mutate;
an apply must back up prompt/model files before replacing them and must not put a
secret value on a command line or in a log line.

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
  symlink escapes are refused before any file is read or written.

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
2. **Adapters + plan/apply** — adapter interface, Orca adapter, Docker/SSH next,
   read-only plan, reviewable apply with backups
   ([#3](https://github.com/charterfold/charterfold/issues/3)).
3. **Prompt + model governance** — versioned charters and job prompts, diffs and
   rollback, shared model policy resolution, prompt agent with per-bot approval
   ([#4](https://github.com/charterfold/charterfold/issues/4)).
4. **Watch** — liveness, model/key consistency, stale-run and run-history checks,
   charter ↔ job-prompt drift alerts
   ([#5](https://github.com/charterfold/charterfold/issues/5)).
5. **Console + HTTP API** — React console and API over the same core domain
   model; an agent can drive it too
   ([#6](https://github.com/charterfold/charterfold/issues/6)).
6. **Later** — GitOps reconciliation, prompt evals + smoke runs, cost/budget
   alerts, Kubernetes adapter.

CI runs typecheck, tests, and the site build on every push and PR
([#7](https://github.com/charterfold/charterfold/issues/7)).

## What v0 leaves open

Deferrals get one `left-undone` issue each, linked here, so they are searchable
and not lost in PR prose.
