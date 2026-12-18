![Charterfold — Provision, prompt, and watch your bot flock.](brand/charterfold-readme-banner.png)

# Charterfold

> Provision, prompt, and watch your bot flock.

Charterfold is a self-hosted control plane for always-on agent bots: declarative
provisioning, versioned prompt and model governance, and operations monitoring
built for long-running bots rather than one-off agents.

**Status: pre-alpha.** The site, [design brief](docs/SPEC.md), v0 fold validation
CLI, and `plan`/`apply` with the `local` reference adapter are live; live
Orca/Docker/SSH adapters, prompt governance, watch, the console, and an official
Docker image are next. Watch the repo or open an issue.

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
- Runtime-agnostic through adapters (Orca first, Docker/SSH next).
- Drift between desired state (Git) and live state is a first-class signal.
- Not a hosted SaaS, not a model gateway, not an agent framework.

## Development

Requires Node 26+. The repo is an npm workspace: `packages/core`
(`@charterfold/core`) holds the spec schema, fold loader and validation;
`packages/cli` (`charterfold`) is the CLI; `site/` is the landing/docs site.
The design brief and contracts live in [`docs/SPEC.md`](docs/SPEC.md).

```sh
npm install
npm test
npm run typecheck
npm run build

# Validate the fictional example folds (or any fold directory)
npm run charterfold -- validate examples/examplebot
npm run charterfold -- validate examples/localbot --json

# Read-only plan and explicit apply with the local reference adapter
npm run charterfold -- plan examples/localbot --adapter local --state /tmp/charterfold-state
npm run charterfold -- apply examples/localbot --adapter local --state /tmp/charterfold-state --json
```

`validate` exits `0` when valid (warnings allowed), `1` on validation errors,
and `2` on usage or unreadable-input errors. `plan` is read-only; `apply` backs
up state/prompt files before writing and copies declared secret files as `0600`
inside `0700` directories from `--secrets-dir`, never printing secret values.
The local adapter is the reference adapter for v0 — live Orca transport
([#8](https://github.com/charterfold/charterfold/issues/8)), Docker/SSH
([#9](https://github.com/charterfold/charterfold/issues/9)), and secret rotation
([#10](https://github.com/charterfold/charterfold/issues/10)) are left undone.

Bots are declared in `bots/<name>.yaml` with Markdown prompts under the fold
root; the v0 schema is documented in [`docs/SPEC.md`](docs/SPEC.md).

## Site

The landing/docs site is a React + TypeScript + Vite app in [`site/`](site/).
GitHub Actions builds it and deploys it to GitHub Pages on pushes to `main`.

```sh
npm install
npm run dev        # local dev server
npm run typecheck
npm run build      # writes dist/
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

The favicon is the Penpot-exported **Charterfold — Brand** mark
([source file · `02 Primitives`](https://design.aster.hn/?screen=workspace&team-id=53079b29-7b8d-80c2-8009-082f642ca1be&file-id=67a31d79-5f2c-808f-8009-1db4c1f4f15a&page-id=67a31d79-5f2c-808f-8009-1db4c1f4f15b)),
copied unchanged to [`site/public/favicon.svg`](site/public/favicon.svg). Full-size
exports live in [`brand/charterfold-mark.svg`](brand/charterfold-mark.svg) and
[`brand/charterfold-mark-512.png`](brand/charterfold-mark-512.png).

Social and README exports from the same Penpot file (boards `Social / Repo card — 1280×640`
and `Social / README banner — 1280×400`):

- [`brand/charterfold-social-card.png`](brand/charterfold-social-card.png) — 1280×640
  GitHub social preview image (Settings → Social preview → upload this PNG);
  also kept as [`brand/charterfold-social-card.svg`](brand/charterfold-social-card.svg).
- [`brand/charterfold-readme-banner.png`](brand/charterfold-readme-banner.png) — 1280×400
  README banner at the top of this file; also kept as
  [`brand/charterfold-readme-banner.svg`](brand/charterfold-readme-banner.svg).

## Repository layout

```
docs/SPEC.md             v0 design brief and contracts
packages/core/           @charterfold/core — spec schema, fold loader, validation, adapters
packages/cli/            charterfold CLI — validate, plan, apply
examples/examplebot/     Fictional example fold (orca adapter spec)
examples/localbot/       Fictional example fold for the local reference adapter
site/                    React + Vite landing/docs site
  public/CNAME           GitHub Pages custom domain
  public/favicon.svg     Penpot-exported mark (unchanged)
  src/                   site source
brand/                   Full-size Penpot exports (mark, social card, README banner)
.github/workflows/       CI + GitHub Pages deploy
LICENSE                  MIT
```
