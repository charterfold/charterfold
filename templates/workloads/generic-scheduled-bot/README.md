# generic-scheduled-bot

Blank workload-neutral scheduled bot: no repo, no forge, no GitHub tooling, no
scraping libraries, and no MCP servers.

Scaffold it with:

```sh
charterfold init myfold --template generic-scheduled-bot
```

Customize the charter, job prompt, model policy, and provide
`examplebot-model-key` in the configured secrets directory. Add only the
capabilities and MCP servers your workload actually needs.
