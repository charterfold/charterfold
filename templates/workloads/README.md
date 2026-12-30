# Workload templates

Built-in workload templates scaffold a validated starting point for common bots
and preset workload-agnostic provisioning defaults (optional forge/repo/identity,
runtime capabilities, suggested per-bot MCP servers, and key bindings):

- `open-source-contributor` — GitHub-attached contributor bot (`github-cli`).
- `forgejo-contributor` — Forgejo-attached contributor bot (git wrapper, no `gh`).
- `daily-digest-emailer` — no repo/forge; scheduled digest email (`python-tools`).
- `generic-scheduled-bot` — blank workload-neutral scheduled bot.

Use `charterfold init <fold> --template <name>`, or choose a template in the
console's **New bot** dialog. All examples use fictional placeholders
(`examplebot`, `example/examplebot`, `git.example.invalid`); secret files stay
outside the template and are provided separately.
