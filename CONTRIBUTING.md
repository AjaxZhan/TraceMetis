# Contributing to TraceMetis

Use Node.js 24+ and npm 11+. Install the exact dependency graph with `npm ci`.

```bash
npm run build
npm run format
npm run check
```

Start with [architecture](docs/architecture.md) and [plugin authoring](docs/plugins.md).

## Pull requests

Open pull requests against the `dev` branch, not `main`. Maintainers merge `dev` into
`main` for releases. A pull request from a fork that targets `main` is moved to `dev`
automatically.

Fork the repository and branch from `dev`:

```bash
git clone https://github.com/<you>/tracemetis.git
cd tracemetis
git remote add upstream https://github.com/tencent/tracemetis.git
git fetch upstream
git switch -c my-change upstream/dev
```

Push the branch to your fork and open the pull request with `dev` as the base branch, for
example at `https://github.com/tencent/tracemetis/compare/dev...<you>:tracemetis:my-change`.

If the branch started from `main`, move your commits onto `dev` first:

```bash
git fetch upstream
git rebase --onto upstream/dev upstream/main my-change
git push --force-with-lease
```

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
