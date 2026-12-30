# daily-digest-emailer

No-forge scheduled bot that assembles and emails a daily digest. It has no
repository or git identity and does not install the GitHub CLI or scraping
libraries.

Scaffold it with:

```sh
charterfold init myfold --template daily-digest-emailer
```

Customize the sources, recipients, prompts, model policy, and provide
`digestbot-model-key` and `digestbot-email-api-key` source files in the
configured secrets directory.
