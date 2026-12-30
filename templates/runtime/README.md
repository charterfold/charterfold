# Runtime image and wrapper templates

Generic, secret-free image recipes and credential wrappers implementing the
provisioning contracts for:

- [#23](https://github.com/charterfold/charterfold/issues/23) runtime schema
- [#24](https://github.com/charterfold/charterfold/issues/24) secret injection
  bindings and credential wrappers
- [#26](https://github.com/charterfold/charterfold/issues/26) agent-config
  renderer and in-place config writes
- [#29](https://github.com/charterfold/charterfold/issues/29) pinned runtime
  image/toolchain recipes

Everything here uses fictional placeholders (`example.invalid`,
`example-runtime`, `example/runtime-base`) and deterministic fixture hashes.
No credentials, secret values, private hosts, or live bot inventories are
included.

## Files

- `recipe.yaml` — machine-readable pins: Node base image/version, checksummed
  runtime release, pinned agent CLI and GitHub CLI versions, non-root `node`
  user, entrypoint and declared volumes, and selectable tool profiles.
- `Dockerfile.base` — generic runtime base image built from the recipe: pinned
  Node, checksum-verified runtime release, pinned agent CLI, common working CLI
  tools, `procps`, optional capability profiles, non-root `node` user, volumes,
  entrypoint. Optional capabilities are opt-in so a bot only carries what its
  workload asks for.
- `Dockerfile.bot` — thin per-bot derivation that replaces only the credential
  wrappers and entrypoint on top of an already-built base image. It runs no
  package installs and bakes no credentials.
- `entrypoint.sh` — generic entrypoint: loads `env-at-startup` secret files
  listed in a path-only manifest (`ENV_NAME=/run/secrets/file` lines, default
  `CHARTERFOLD_SECRET_ENV_MANIFEST=/run/charterfold/env-at-startup.list`), sets
  optional `GIT_SSH_COMMAND` from a deploy-key path, then `exec`s the command.
  Values are never echoed or placed on argv.
- `load-secret-env.sh` — sources a single `0600` secret file into an env var.
- `gh-wrapper.sh` — `gh` wrapper reading `CHARTERFOLD_GH_TOKEN_FILE` on demand
  and execing `CHARTERFOLD_GH_BIN` (default `/usr/local/bin/gh-bin`). It is
  staged at `/usr/local/libexec/charterfold/gh-wrapper` and exposed as
  `/usr/local/bin/gh` only by the `github-cli` profile.
- `git-credential-helper.sh` — git credential helper reading
  `CHARTERFOLD_GIT_TOKEN_FILE` on demand (emits only the git credential
  protocol response, never logs the value).
- `profiles/` — optional tool profiles selected at base build time with
  `--build-arg TOOL_PROFILES=document-tools,python-tools,skills`.

## Build usage

Replace the sample pins in `recipe.yaml` and the `ARG` values in
`Dockerfile.base` with the operator's verified release versions and checksums
before a real build:

```sh
docker build \
  -f templates/runtime/Dockerfile.base \
  --build-arg RUNTIME_VERSION=<pinned-version> \
  --build-arg RUNTIME_BASE_URL=<https-base-url> \
  --build-arg RUNTIME_SHA256_AMD64=<sha256> \
  --build-arg RUNTIME_SHA256_ARM64=<sha256> \
  --build-arg AGENT_CLI_VERSION=<pinned-version> \
  --build-arg GH_VERSION=<pinned-version> \
  --build-arg GH_SHA256_AMD64=<sha256> \
  --build-arg GH_SHA256_ARM64=<sha256> \
  --build-arg TOOL_PROFILES=document-tools,python-tools \
  -t example/runtime-base:<pinned-version> \
  templates/runtime
```

A thin per-bot image replaces wrapper/entrypoint files only (for example a
generated per-bot build context with the same filenames and no secrets):

```sh
docker build \
  -f templates/runtime/Dockerfile.bot \
  --build-arg BASE_IMAGE=example/runtime-base:<pinned-version> \
  -t example/examplebot-runtime:<pinned-version> \
  templates/runtime
```

### Tool profiles

Select profiles without duplicating the base image by passing
`TOOL_PROFILES` (comma or space separated) or by setting
`runtime.image.override.tools` in a bot spec; live adapters (#8/#9) map that
list to base-image build args or a recipe build. Unknown profile names fail the
build.

- `github-cli` — installs the checksum-verified GitHub CLI and exposes the
  secret-free `gh` wrapper. Omit it for Forgejo/no-forge bots that do not need
  GitHub.
- `git` — installs Git and wires the generic credential helper.
- `node` — selects a Node.js major version (`node`, or `node@<major>`).
- `curl` — installs the curl HTTP client.
- `playwright-cli` — installs `@playwright/cli` and the Chromium runtime.
- `document-tools` — installs `pandoc` and `poppler-utils`.
- `python-tools` — installs Python 3, creates `/opt/charterfold/venv`, and
  installs the pinned requirements in `profiles/python-tools.requirements.txt`.
- `skills` — creates `/home/node/.agents/skills` as a mountpoint; actual skills
  are mounted read-only by the adapter, never baked into the image.

## Relationship to the rest of Charterfold

- **#23 runtime fields**: a bot's `runtime.image` selects a recipe
  (`runtime.image.recipe`, mapped to this base recipe), optionally with
  `override.base` (replaces the base image reference) and `override.tools`
  (selects tool profiles). `runtime.container.user` is `node`, `container`,
  `ports`, `volumes` and non-secret `env` stay declarative in the bot spec.
- **#24 secret bindings**: `runtime.secretBindings` determines where adapters
  mount per-bot `0600` secret files and what consumes them:
  `env-at-startup` writes a path-only manifest line for `entrypoint.sh`;
  `wrapper` sets `CHARTERFOLD_GH_TOKEN_FILE`/`CHARTERFOLD_GIT_TOKEN_FILE` for
  the wrappers; `ssh-deploy-key` sets `CHARTERFOLD_SSH_KEY_FILE` and
  `CHARTERFOLD_SSH_KNOWN_HOSTS_FILE` to the mounted key/known-hosts paths.
  Values never appear in images, Dockerfiles, env files, argv or logs.
- **#26 agent config**: the app adapter writes the rendered agent config into
  its single-file bind mount in place, preserving the inode; this recipe only
  provides the runtime directories and `node` user.
- **#8/#9 adapters**: live Orca/Docker adapters consume `recipe.yaml`,
  `Dockerfile.base`/`Dockerfile.bot`, cleanup/entrypoint contracts and the
  manifest format to materialize containers. This story does not implement
  deployment transport.
- **#12 workload templates**: workload templates scaffold a fold (bot specs,
  prompts, jobs) for common bot purposes; these runtime recipes describe the
  **image/toolchain** those bots run in. They are separate layers: a workload
  template may reference a runtime recipe, but not duplicate it.

## Deterministic check

CI runs a deterministic template validation (no network, no Docker daemon):

```sh
npm run check:templates
```

It parses `recipe.yaml`, verifies pins/checksums/profiles, checks the
Dockerfiles match the recipe and keep the per-bot derivation thin, checks all
shell templates with `sh -n`, dry-runs every tool profile, validates pinned
Python requirements, and exercises `entrypoint.sh` against a temp manifest to
confirm values are loaded without being printed. Public URLs in the recipes must
be `*.invalid` placeholders or the public GitHub CLI release host.
