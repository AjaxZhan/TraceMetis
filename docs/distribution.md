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

Before publication, select a license, confirm namespace ownership, define the
compatibility policy, install all packed dependency packages in a clean directory,
and test the CLI there. Releases should pin the workspace dependency versions and
publish dependencies before the CLI. Publishing remains a deliberate release step.

The future viewer may be bundled into an HTML exporter. Its source and frontend
build tooling should not become dependencies of the data contracts or core.

Reference: [npm package files and executable entries](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/).
