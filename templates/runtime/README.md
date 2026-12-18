# Runtime templates

Generic, secret-free templates for the provisioning work tracked in:

- [#23](https://github.com/charterfold/charterfold/issues/23) runtime schema
- [#24](https://github.com/charterfold/charterfold/issues/24) secret injection
  bindings and credential wrappers
- [#29](https://github.com/charterfold/charterfold/issues/29) pinned runtime
  image/toolchain recipes

These files contain placeholders only; concrete wrappers should configure
`CHARTERFOLD_GH_TOKEN_FILE`, `CHARTERFOLD_GIT_TOKEN_FILE` and
`CHARTERFOLD_GH_BIN` for the mounted secret path and wrapped binary. They read
`0600` files at runtime, never accept secret values on argv, and never echo
values. The image recipe work in #29 will package concrete non-root runtime
images using these patterns.
