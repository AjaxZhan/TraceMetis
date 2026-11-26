# Distribution

TraceMetis is a TypeScript/Node.js project. The CLI package is named `tracemetis`
and exposes the `tracemetis` executable through npm's `bin` field. Internal
workspace names use the proposed `@tracemetis/*` namespace; this does not reserve
or establish ownership of that npm scope.

All current packages are private development packages. Nothing here publishes,
reserves names or configures registry tokens.

## Local package checks

```bash
npm ci
npm run check
npm pack --workspace tracemetis --dry-run --ignore-scripts
```

TypeScript project references emit ESM JavaScript and declarations to each
package's `dist` directory. Package export maps expose the public API and any
named plugin modules a host can load.
Package files are allowlisted to build outputs and their TypeScript sources so
source and declaration maps resolve correctly. Build metadata is excluded, and npm
includes its standard manifest files.
The CLI also bundles the five versioned goal-analysis rules under `standards/<language>/`,
so `analyze` and `analyze-goals` need no separate checkout of the rules. A file missing
in the analysis language is read from `en/`. `--standards-dir` remains available for explicit
rule overrides, with language subdirectories or as one flat set of files. Presentation
prompts ship with `@tracemetis/presentation`.

Before publication, confirm namespace ownership, define the compatibility policy, copy
`LICENSE` into each package (and `THIRD_PARTY_NOTICES` into `@tracemetis/web`), install all
packed dependency packages in a clean directory, and test the CLI there. Releases should pin the workspace dependency versions and
publish dependencies before the CLI. Publishing remains a deliberate release step.

The `@tracemetis/web` package ships the prebuilt browser bundle (`dist/browser/app.js` and
the stream worker `dist/browser/streams.js`, built by `npm run build`) and its `assets/` styles. The bundle has no browser runtime
dependencies; esbuild is a build-time development dependency only. It keeps the `/*!`
license comments of the bundled icons, so `app.js` and every exported page carry them. The service binds
to loopback and needs no network access. Its implementation stays outside the data
contracts and core.

Reference: [npm package files and executable entries](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/).
