# Contributing

- Zero runtime dependencies, Node >= 22, ESM. Do not add a dependency; use `node:` built-ins.
- `npm test` must pass (it uses `node:test`, no network, no real Claude). Add a test with every behaviour change.
- Keep the style of the surrounding code: small functions, pure step builders in `lib/admin.js`, comments only for the why.
- Shell scripts: `bash -n` and `shellcheck` clean; installer changes must keep `--dry-run` accurate.
- No personal values (names, e-mails, hostnames, IPs) in code, tests, docs or examples; use placeholders.
- Never commit secrets. Run `gitleaks detect` before opening a pull request.
- Security issues: see SECURITY.md, do not file them as public issues.
