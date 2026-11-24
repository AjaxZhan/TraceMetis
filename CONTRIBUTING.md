# Contributing to TraceMetis

Use Node.js 24+ and npm 11+. Install the exact dependency graph with `npm ci`.

```bash
npm run build
npm run format
npm run check
```

Start with [architecture](docs/architecture.md) and [plugin authoring](docs/plugins.md).

## Changes

- Put source-specific, model-specific and export-specific behavior in plugins.
- Use explicit dependency arguments and public package entry points.
- Keep domain code independent of Node, plugin runtime and frontend details.
- Preserve event identities and source evidence through every transformation.
- Add behavioral tests for new functionality and meaningful failure cases.
- Run model evaluations separately from deterministic software tests.
- Do not add live credentials or raw private traces to tests.
- Keep the license notice of third-party icons or code in the browser bundle as a `/*!`
  comment, which the bundler keeps, and list it in `THIRD_PARTY_NOTICES`.

A new workspace package is discovered automatically and must match a rule in
`tooling/boundaries.js`. Add it to the root `tsconfig.json` references and
reference its workspace dependencies from its own `tsconfig.json`. Change a rule
only when the architecture intentionally changes, and update
`docs/architecture.md` with it.
For a contract change, describe the compatibility impact and update the relevant
schema/API version when required. During this development phase those contracts
remain provisional.
