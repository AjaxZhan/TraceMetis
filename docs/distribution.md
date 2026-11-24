# Distribution

TraceMetis is a TypeScript/Node.js project. The CLI package is named `tracemetis`
and exposes the `tracemetis` executable through npm's `bin` field. Internal
workspace names use the proposed `@tracemetis/*` namespace; this does not reserve
or establish ownership of that npm scope.

All current packages are private development packages. The scaffold does not
publish, reserve names, create a GitHub repository, or configure registry tokens.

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
includes its standard manifest files. Historical logs and prototype files are not
part of these packages.
The CLI also bundles four versioned goal-analysis rules under `standards/<language>/`,
so `analyze` and `analyze-goals` do not require a Python prototype checkout. A file missing
in the analysis language is read from `zh/`. `--standards_dir` remains available for explicit
rule overrides, with language subdirectories or as one flat set of files. Presentation
prompts ship with `@tracemetis/presentation`.

Before publication, select a license, confirm namespace ownership, define the
compatibility policy, install all packed dependency packages in a clean directory,
and test the CLI there. Releases should pin the workspace dependency versions and
publish dependencies before the CLI. Publishing remains a deliberate release step.

The `@tracemetis/web` package ships the prebuilt browser bundle (`dist/browser/app.js`,
built by `npm run build`) and its `assets/` styles. The bundle has no browser runtime
dependencies; esbuild is a build-time development dependency only. The service binds
to loopback and needs no network access. Its implementation stays outside the data
contracts and core.

Reference: [npm package files and executable entries](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/).
