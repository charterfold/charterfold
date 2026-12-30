# forgejo-contributor

Forgejo-attached contributor bot that triages issues on a schedule without the
GitHub CLI or scraping libraries.

Scaffold it with:

```sh
charterfold init myfold --template forgejo-contributor
```

Customize the git host/repo, forge/prompt content, model policy, and provide
`forgebot-model-key` and `forgebot-forge-token` source files in the configured
secrets directory. The git credential wrapper handles the Forgejo token; no
`github-cli` capability is selected.
