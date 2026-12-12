# Contributing

- `src/core/` owns session behavior; CLI, MCP, HTTP and Web are adapters. The browser imports only the shared contract from `src/`.
- Validate at entry points. Keep input lease checks and unique output frames. Never replay uncertain commands automatically.
- Keep secrets, real assets and generated output out of the repository and tests.
- Use focused regression tests against synthetic fixtures; run `npm run verify`.
- Record the behavior change and verification in the Git commit. Iteration branches are not deployments.
