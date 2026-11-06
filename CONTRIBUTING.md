# Contributing to TraceMetis

Use Node.js 24+ and npm 11+. Install the exact dependency graph with `npm ci`.

```bash
npm run build
npm run format
npm run check
```

Start with [architecture](docs/architecture.md) and [plugin authoring](docs/plugins.md).
The current branch is a scaffold. Keep a clear distinction between interface
definitions, executable infrastructure, and working analysis features.

## Changes

- Put source-specific, model-specific and export-specific behavior in plugins.
- Use explicit dependency arguments and public package entry points.
- Keep domain code independent of Node, plugin runtime and frontend details.
- Preserve event identities and source evidence through every transformation.
- Add behavioral tests for new functionality and meaningful failure cases.
- Run model evaluations separately from deterministic software tests.
- Do not add live credentials or raw private traces to tests.

A new workspace package is discovered automatically and must match a rule in
`tooling/boundaries.js`. Add it to the root `tsconfig.json` references and
reference its workspace dependencies from its own `tsconfig.json`. Change a rule
only when the architecture intentionally changes, and update
`docs/architecture.md` with it.
For a contract change, describe the compatibility impact and update the relevant
schema/API version when required. During this development phase those contracts
remain provisional.

The research examples and Python prototype are outside the new build. New
TypeScript implementations need their own fixtures and should not depend on the
historical scripts at runtime.
