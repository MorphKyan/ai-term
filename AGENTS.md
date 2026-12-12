# Project guidance

Read [the contribution rules](CONTRIBUTING.md) and [product acceptance criteria](PRODUCT.md) before changing the repository.

- This project uses TypeScript / Node.js 24 and native tmux control mode.
- Run `npm run test:unit` for focused unit tests and `npm run verify` for lint, formatting, type checks, tests, build and browser checks.
- Tests must use a private temporary state directory and dedicated local tmux socket. Never run the test suite against real bastion assets.
- Keep credentials outside the repository. Never print passwords or verification codes, add them to command arguments, or include them in tool prompts. Use private files or hidden browser inputs.
- Every managed terminal write must pass through the session manager and check the current lease. Stale completions and timeout callbacks must not affect a new owner.
- Execution completion is determined by a unique output frame, not silence or generic prompt matching. Shell prompts are used to confirm the terminal is safe to reuse.
- Preserve SSH when stopping the daemon. Unknown results must never trigger automatic command retries.
- No Git remote is configured; do not add one without an explicit request.

## Asset access

- Use this project's `bastion-bridge` CLI / MCP for Qizhi assets listed in the local private configuration. Provide the configured asset name or IPv4 to `acquire`. Use the asset name if multiple records share an IPv4. Use the configured asset name for the default SSH session or name~label for an independent one. Reuse a connection by its full key. Use watch for read-only observation. SFTP uses the base asset name.
- Use `acquire → exec → release`. For `exec`, `release`, and other calls that use the lease, pass the returned `session.asset` and current `lease.token`. Enter passwords and verification codes through the web interface or private files as documented in README.md.
- All other servers continue to use their existing direct-SSH connections. Preserve `/root/.ssh/config`, SSH keys, host records, and the `qizhi-bastion` alias.
- Keep the project's configuration/state and managed sessions, OpenSSH, and shared tmux installation.

## Local Java

If Java is needed, select an installed JDK 21 with SDKMAN in the build shell.
