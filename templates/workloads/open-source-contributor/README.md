# open-source-contributor

GitHub-attached contributor bot that triages issues and reviews PRs on a
schedule.

Scaffold it with:

```sh
charterfold init myfold --template open-source-contributor
```

Customize the metadata/repo, charter and prompts, model policy, and provide
`examplebot-model-key` and `examplebot-github-token` source files in the
configured secrets directory. The `github-cli` capability is selected; remove
it for a bot that does not need GitHub.
