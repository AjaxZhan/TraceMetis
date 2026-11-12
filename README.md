# TraceMetis

**Make sense of every agent run.**

TraceMetis is a modular TypeScript project for turning agent execution traces into
inspectable goal structures, evidence-backed summaries, and readable views.

## Current status

This branch contains an **architecture scaffold**, not a working trace analyzer.

- Implemented infrastructure: npm workspaces, strict TypeScript builds, a small
  explicit plugin registry, CLI help/version, and architecture checks.
- Implemented trajectory processing: Claude Code and Codex JSONL source plugins,
  deterministic action grouping, intent excerpts for independent checks, and
  a persistent work directory with file-based checkpoints for automatic resume.
  See the [usage example](plugins/README.md).
- Defined contracts: source events, actions, goals, evidence, presentations,
  checkpoints, a typed stage graph with session- and collection-scoped stages,
  checks and repair, six extension points,
  plugin lifecycles, configuration-driven plugin loading, bounded revision updates,
  stable node identity rules, and full committed views for a future live viewer.
- Remaining analysis work includes model clients, goal and presentation stages,
  goal checks, the general stage runner, the plugin host and visualization.

## Development

Use Node.js 24+ and npm 11+.

```bash
npm ci
npm run build
npm start -- --help
npm start -- --version
npm run check
```

Run the same command again after appending to the log. The JSON summary shows
the committed revision, events read in this invocation and total events/actions.

```sh
npm start -- trajectory claude-code examples/g5c/raw/session.jsonl
```

Use `codex` for a rollout or exec JSONL file. The CLI creates `~/.tracemetis`
by default. Set `TRACEMETIS_WORK_DIR` or pass `--work_dir <directory>` to
choose another location. The CLI reports the path to the Markdown action list.
See the [work directory layout](plugins/README.md#resume-a-trajectory).

The executable is named `tracemetis`. npm packages are local, private development
packages at this stage; nothing in this repository has been published by this work.

## Structure

| Location              | Responsibility                                             |
| --------------------- | ---------------------------------------------------------- |
| `packages/contracts`  | Framework-independent data and wire-format types           |
| `packages/core`       | Stage graph, ports and pipeline contracts                  |
| `packages/plugin-sdk` | Extension points, configuration and lifecycle contracts    |
| `packages/runtime`    | Explicit registration and composition boundaries           |
| `packages/cli`        | The `tracemetis` executable                                |
| `plugins/template`    | Independently packaged, compile-checked authoring template |
| `plugins/trajectory`  | Claude Code and Codex sources and action grouping          |
| `plugins/local-store` | Local file storage and revision-checked commits            |
| `viewer`              | Boundary and requirements for a future viewer              |
| `schemas`             | Plan for runtime validation of external data               |
| `evals`               | Separate model-quality and reader-task evaluation plan     |
| `tests`               | Package boundaries, registry behavior and type contracts   |
| `tooling`             | Package dependency rules shared by tests and lint          |

Dependency direction:

```text
contracts ← core ← plugin-sdk ← runtime ← cli
               ↖───────────────┘
plugins → core + plugin-sdk
cli → trajectory + local-store
viewer  → contracts
```

Services are selected and wired explicitly. Plugins own their resources. The
analysis core has no dependency on plugin discovery, a DI framework, or UI code.

## Read next

- [Architecture and invariants](docs/architecture.md)
- [Writing a plugin](docs/plugins.md)
- [Implementation roadmap](docs/roadmap.md)
- [Distribution](docs/distribution.md)
- [Contributing](CONTRIBUTING.md)

## Research material

The existing Python scripts, G5-C examples, root-level research notes and theory
material remain as historical references. They are outside this TypeScript build
and its package outputs. The new contracts do not promise compatibility with the
prototype's JSON files. [PLAN.md](PLAN.md) records the original product plan;
[the roadmap](docs/roadmap.md) records this scaffold's implementation status.
