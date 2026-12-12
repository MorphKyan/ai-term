# Contributing to AI Term

## Boundaries

- `src/shared.ts` holds cross-surface types and pure helpers. Keep filesystem, process and network access out of it.
- `src/core/` owns domain behavior and state. HTTP, CLI, MCP and React are adapters; do not make the core import them.
- `web/` uses the shared contract and the existing HTTP interfaces. Do not import server internals into the browser.
- Put input validation at the boundary. Keep state changes explicit. Prefer small pure functions for derived UI state and table-driven tests for edge cases.
- Keep the existing ownership checks in place. Do not add background command execution, automatic retries for indeterminate outcomes, or new access routes as part of UI work.
- Use strict TypeScript. Use `unknown` for untrusted values and narrow it; new explicit `any` needs a short justification. Keep user-facing errors actionable and free of credentials or internal traces.

## Definition of done

1. State the user-visible outcome and the failure case the change handles.
2. Cover the changed path with a focused test (real browser interaction for UI behavior when practical).
3. Run `npm run verify`: lint, formatting, type checks, tests, build and Chromium checks. Keep failures visible.
4. Use only synthetic data, temporary state and dedicated local test sockets. Do not use real portal accounts, assets or credentials in tests.
5. Add a short entry to the product iteration log. Do not merge, deploy or publish a package from an iteration branch without a separate decision.

Code samples and user docs must use fictional addresses and accounts. Do not commit runtime state, credentials, generated `dist/`, or browser test output.
