# Provisioning gap analysis (v0)

**Status:** background analysis; nothing in this document is implemented yet.
Work is tracked in the GitHub stories linked below — the issues are the source
of truth for scope and acceptance criteria, and this document is the shared
context behind them. It answers one question: can the current Charterfold
plan/apply recreate a production always-on bot deployment of the kind
operators run today?

**Story issues:** runtime schema [#23](https://github.com/charterfold/charterfold/issues/23),
secret injection/wrappers [#24](https://github.com/charterfold/charterfold/issues/24),
job/automation fields [#25](https://github.com/charterfold/charterfold/issues/25),
agent-config/MCP renderer [#26](https://github.com/charterfold/charterfold/issues/26),
live watch signals [#27](https://github.com/charterfold/charterfold/issues/27),
adoption/import [#28](https://github.com/charterfold/charterfold/issues/28),
runtime image/toolchain recipes [#29](https://github.com/charterfold/charterfold/issues/29);
existing adapters [#8](https://github.com/charterfold/charterfold/issues/8)
(Orca) and [#9](https://github.com/charterfold/charterfold/issues/9)
(Docker/SSH).

## Short answer

**Not yet.** The current `plan`/`apply` pipeline reconciles logical desired
state into the `local` reference adapter. It cannot provision real runtime
containers, bot images/toolchains, mounts, network bindings, injected secrets
or Orca bot/automation state, and the current `Bot`/`Fold` schema cannot yet
express several of those fields.

It can already describe the logical subset: bot identity, repo/GitHub identity,
shared model policy and per-bot exceptions, a charter plus scheduled job
prompts, per-bot/shared secret names, MCP server configuration, and monitoring
settings. Everything that turns that state into a working containerized bot is
still missing.

## Reference deployment shape (abstracted)

The deployment pattern Charterfold needs to reproduce looks like this (generic
placeholders only):

- **One dedicated container per bot**, running its own agent runtime server
  (Orca in the reference deployments), with its own hostname/instance identity,
  state directory, port, secrets and credentials. A new bot never shares a
  container with an existing one.
- **Pinned runtime image**: a base image built from a checksum-verified runtime
  release, a pinned Node runtime and agent CLI, common shell/network tools
  (git, `gh`-style GitHub CLI, `jq`, ripgrep, tmux, curl, SSH client, Python),
  web-scraping and headless-browser dependencies, and process-inspection tools
  (`procps`) so the runtime's process sweeper works. Some deployments derive a
  thin per-bot image that only replaces credential wrappers and the entrypoint.
- **Optional toolchains**: selected bots add document-conversion packages,
  Python libraries, or read-only mounted skill directories. Tool availability is
  part of the runtime image contract, not something the control plane installs
  ad hoc on the host.
- **Container policy**: non-root `node` user, `restart: unless-stopped`, a
  fixed hostname/instance ID, a LAN or loopback bind address with host/container
  port parity, shared-memory size, memory/swap caps for runaway agent terminals,
  and runtime serve flags (supervised mode, no public pairing, restricted
  pairing address, explicit port).
- **Persistent mounts**: host data directories for runtime config, workspaces
  and the agent's home/bot folders; a read-only agent config file (MCP/model
  config); read-only per-bot secret directories; optional extra data,
  issue-output, tool or skills mounts. Mounted single files must be written in
  place, not replaced by rename, so running containers see the new inode.
- **Credential injection semantics**:
  - provider API key file → read once by entrypoint into the runtime process
    environment (never on argv or in config);
  - GitHub token file → read on demand by a wrapped `gh` and a git credential
    helper, one token per bot, never shared across bots;
  - optional SSH deploy key + `known_hosts` exposed via a git SSH command
    environment variable for private Git hosts;
  - non-secret environment variables (timezone, instance IDs, application URLs
    and feature flags) per bot.
- **Orca/agent lifecycle**:
  - one bot identity per container, plus a bot folder that may not equal the
    Charterfold bot name;
  - multiple scheduled automations per bot created **inside the container** with
    cron schedule, timezone, agent id, model/effort, run mode (`new` session),
    optional precheck, and prompt text;
  - one shared model policy propagated to both the agent's `opencode.json`
    `model` field and every automation, with catalog validation;
  - live `SOUL.md` + job prompts, bot-owned `MEMORY.md` that tooling must not
    overwrite, and backups/history for prompt edits;
  - some steps are owner/UI actions rather than CLI/API actions: creating the
    bot, attaching an avatar, starting the bot's home chat so the model picker
    is populated.
- **Operational checks**: dedicated container/port checks, secret file modes,
  isolation (exactly one bot), home chat exists, avatar set, `ps` available,
  model catalog/automation consistency, provider key present in PID 1's
  environment (count only, never value), and run history/stale-run checks.

## Coverage matrix

| Area | Current Charterfold | Gap |
|---|---|---|
| Bot identity, repo, GitHub identity | Logical fields in `Bot` spec | Needs runtime bot-folder alias / mapping; wired injection not implemented |
| Shared model policy + exceptions | Resolved in core, shown in CLI/API/console, editable | Not propagated into live agent config or automations |
| Charter + scheduled jobs | Cron + prompt paths validated/planned | Missing timezone, agent, model/effort, run mode, precheck, automation IDs/removal semantics |
| Secrets scoping + rotation | Per-bot/shared policy, hashes, `0600`/`0700` local files | No source→destination mount path, filename, env-injection or wrapper semantics |
| MCP server configuration | `mcp.yaml` defaults + per-bot overrides, validated command/args/env refs | No renderer for agent `opencode.json`; absolute binary commands rejected today; runtime tool paths unknown |
| Container/runtime provisioning | Local reference + Docker/SSH generated runtime dirs/Compose over SSH runner (#9) + Orca runner adapter with automation/model sync and owner-action reporting (#8) | Adoption safety (#28) |
| Images/toolchains | Charterfold CLI image plus pinned base/per-bot runtime recipes and tool profiles under `templates/runtime/` (#29) | Live adapters must still build/materialize recipe images; workload templates remain #12 |
| Container policy/network | `runtime.placement` string only | Ports/bind/parity, hostname/instance ID, restart, shm/memory caps, user, serve flags, health/preflight |
| Mounts/environment | None in Bot spec | Config/workspaces/home/secret/skills/data mounts, read-only flags, non-secret env vars |
| Secret injection/wrappers | Local file copies only | Mounted secret path conventions, file→env-at-startup, on-demand CLI/git credential wrappers, deploy-key env |
| Live watch signals | Live signal contract + pure checks over local/Docker/Orca sanitized fixtures/providers (container/ports/mounts/secret modes/keys/catalog/owner/automations/runs) with warning degradation (#27) | Time-series/hosted alerting remain non-goals; fixture runner coverage |
| Migration/adoption | Read-only snapshot adoption preview + confirm/override-gated fold import with backups/history and no-op plan (#28) | Live owner UI actions remain external; adoption does not mutate containers/secrets |

## Capability gaps in detail

1. **Live adapter transport (#8, #9).** `plan`/`apply` must be able to inspect
   real hosts, build/pull images, create/update/remove containers, bind mounts,
   expose ports, write/inspect runtime config and run in-container runtime CLI
   commands. Today only a local directory adapter exists and no command spawns
   container tooling.
2. **Runtime model extensions.** A `Bot` spec needs a place for image/build and
   toolchain selection, container identity and policy, ports, volumes, env and
   secret bindings, plus job fields that map one-to-one to runtime automations
   (timezone, agent, model/effort override, run mode, precheck).
3. **Secret injection model (#20).** The current per-bot/shared name + hash
   model is a good ownership/rotation base, but adapters need destination
   semantics: where each secret directory is mounted, whether read-only, which
   file names exist inside it, which consumer reads each file (PID 1 env vs
   `gh` wrapper vs git helper vs SSH deploy key), and never copying values into
   backups/history/logs/specs.
4. **Toolchain/image provisioning (#12).** Templates or image recipes must
   describe the runtime base (runtime tarball checksum, Node, agent CLI,
   scraping/headless deps, GitHub CLI, git wrappers, process tools) and
   optional per-bot additions (document libraries, skills mounts). Thin per-bot
   images should be derivable without duplicating the whole toolchain.
5. **Orca lifecycle (#8).** The adapter must inspect the in-container runtime,
   create/edit/remove automations with the right flags, sync the shared model
   into both the agent config file and all automations, write prompt files
   safely with backups, respect bot-owned memory, and detect automation-ID
   churn. Owner-only UI actions need explicit handled/deferred states rather
   than pretending automation can do them.
6. **Agent-config/MCP rendering (#19).** Existing deployments configure MCP
   servers inside the agent's `opencode.json` (including local binary command
   paths). Charterfold's `mcp.yaml` model needs a renderer into that file,
   support for absolute/interpreter-free command paths (or declared tools),
   in-place single-file writes, and validation that referenced tools exist in
   the chosen image.
7. **Live checks/monitoring.** The pure watch check contract is ready, but
   real adapters must supply container/runtime signals rather than fixture
   JSON: running state, port bind, automation/run history, model catalog and
   consistency, key presence in PID 1 env (boolean/count), file modes, home
   chat/avatar, and isolation.
8. **Adoption/migration.** Existing bots have live state, prompts, automation
   IDs, secrets and avatars. A plan must support importing/adopting them into
   desired state (or explicitly reporting drift) before any apply can replace a
   working runtime safely. Desired-state edits vs live-console edits also need
   an ownership rule so drift is detected, not silently overwritten.

## Proposed model shape (not implemented)

Illustrative only — field names are proposals for discussion, using fictional
placeholders:

```yaml
apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
  githubIdentity: examplebot
runtime:
  adapter: docker           # orca/docker/ssh/local (live adapters pending)
  placement: host:worker-1
  botName: examplebot       # runtime bot-folder/identity alias
  image:
    base: example/orca-runtime:1.0.0   # pinned/checksummed recipe
    tools: [scraping, github-cli, process-tools]
  container:
    name: examplebot-runtime
    hostname: examplebot-runtime
    restart: unless-stopped
    shmSize: 1gb
    memoryMax: 16g
    memorySwapMax: 0
    user: node
    command: [serve, --supervise, --no-pairing, --refuse-public]
  ports:
    - bind: 192.0.2.10      # documentation IP; operator LAN/loopback address
      publish: 6700
      target: 6700
  volumes:
    - source: /srv/examplebot/data/orca-home
      target: /home/node/.orca
    - source: /srv/examplebot/opencode.json
      target: /home/node/.config/opencode/opencode.json
      readOnly: true
  env:
    TZ: Etc/UTC
    INSTANCE_ID: examplebot-runtime
  secretMounts:
    - secret: provider-api-key
      targetDir: /run/secrets
      fileName: provider_api_key
      readOnly: true
      injectEnv: PROVIDER_API_KEY     # read once at startup
    - secret: github-token
      targetDir: /run/secrets
      fileName: github_token
      readOnly: true
      consumer: gh-git-wrapper        # read on demand by wrappers
  secrets:
    - provider-api-key
    - github-token
  # mcp: ... (see docs/SPEC.md; needs renderer to agent config)
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      timezone: Etc/UTC
      agent: opencode
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 360
  alerts: [webhook:ops]
```

## What already fits

- One-bot-per-container isolation matches Charterfold's Bot/Fold boundary.
- Shared model policy resolution (with per-bot exceptions) matches the desired
  single model policy + explicit exceptions model.
- Charter + job prompt files and cron validation match the prompt/automation
  split, once job metadata is widened.
- Per-bot/shared secret ownership, hash-only rotation, `0600`/`0700` handling
  and redaction invariants provide the right safety base for injection.
- MCP server config with explicit `{secret}`/`{value}` env references and
  shell-free `command`/`args` gives a base for generating agent config.
- Pure watch checks, prompt diff/backup/history and model/prompt API+console
  editing cover the operations layer once live adapters feed real state.

## Decision points before sequencing

1. **Transport first:** generate Docker Compose/runtime directories on a host
   over SSH, or talk to Docker/Orca APIs? Which adapter is first: Docker/SSH or
   Orca? (Public issues #8 and #9.)
2. **Image/toolchain ownership:** are toolchains declared in the Bot spec,
   named template/image recipes, or built by an adapter from templates? How are
   runtime tarballs/checksums version-pinned? (Overlaps #12.)
3. **Secret injection contract:** finalize mount-path/filename/env/wrapper
   bindings and how they relate to the existing `<secretsDir>/bots/<bot>/...
   source layout.
4. **Job schema ↔ Orca automation mapping:** which Orca automation fields are
   first-class (timezone, agent, effort, run mode, precheck) vs adapter-specific
   config?
5. **Ownership during migration:** is the fold source of truth immediately, or
   does Charterfold adopt live files as baseline first? What is allowed to be
   overwritten on apply, and how are owner-created artifacts (bot identity,
   avatar, home chat) represented?
6. **Watch/adopt verification:** what live checks must pass before an existing
   bot is considered safely adopted, and how are automation-ID replacements
   handled?

Related public issues: [#8](https://github.com/charterfold/charterfold/issues/8)
(Orca transport), [#9](https://github.com/charterfold/charterfold/issues/9)
(Docker/SSH adapters), [#12](https://github.com/charterfold/charterfold/issues/12)
(templates), [#19](https://github.com/charterfold/charterfold/issues/19)
(MCP config), [#20](https://github.com/charterfold/charterfold/issues/20)
(per-bot secrets).
