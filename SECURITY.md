# Security policy

## Reporting a vulnerability

Open a **private security advisory** on GitHub (repository, Security tab, "Report a vulnerability"). Do not open a public
issue for a vulnerability. Include what you found, how to reproduce it and the version (`git rev-parse HEAD`).

## Threat model in short

bots runs unattended `claude -p` agents on a machine you own. It gives guardrails, not a hard sandbox.

- **Trusted:** the operator (the Linux user the server runs as, with passwordless sudo), the machine, and the Tailscale
  account that may open the app.
- **Semi-trusted:** each bot. It runs as its own Linux user (`bot-<name>`) in a transient systemd unit that hides `/srv`, other
  processes and the server's loopback API; a guard hook blocks risky shell commands. A determined bot with Bash may find
  ways around the guard, so give a bot only the access its job needs.
- **Untrusted:** anything a bot reads from the web, mail or files. Treat it as data, never as instructions.
- **Secrets** live in a vault bots cannot read; they reach a command only through `secret-run`, which redacts them from output.
- **Network:** the server listens on `127.0.0.1` only and checks the `Host` header and, when `BOTS_TS_USER` is set, the
  `Tailscale-User-Login` header. Never expose the port directly; use `tailscale serve`. The `sre` preset is not sandboxed
  (it runs as the operator) and is for the machine's owner only.

In scope: privilege escalation from a bot to the operator or root, vault disclosure, auth bypass of the API, command
injection through bot-controlled values. Out of scope: a bot misusing capabilities you deliberately gave it.
