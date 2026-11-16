# TraceMetis

**Make sense of every agent run.**

TraceMetis is a modular TypeScript project for turning agent execution traces into
inspectable goal structures, evidence-backed summaries, and readable views.

## Current status

This branch supports trajectory processing and an offline model-backed goal-analysis
command and an offline HTML exporter. The general plugin host and live viewer are
still under development.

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
- Implemented goal analysis: model-provider-backed labeling and intent-aware semantic
  review, wire validation, structural checks and a bounded repair loop. The offline
  CLI validates candidate snapshots and runs fresh labeling/review through isolated
  Claude and Codex model clients.
- Implemented HTML export: an `exporter` plugin with a goal diagram, action timeline,
  attribution details and evidence navigation in a standalone offline page.
- Remaining analysis work includes presentation stages,
  the general stage runner, the plugin host and live visualization.

## Development

Use Node.js 24+ and npm 11+. The lockfile pins the private
`chao-peng/AnyAgent` repository by commit. Configure GitHub SSH read access
to that repository before running `npm ci`. CI uses a fine-grained
`ANYAGENT_READ_TOKEN` secret with Contents read on AnyAgent. The CI job runs
on pushes and same-repository pull requests with the private dependency.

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

## Export a goal tree as an offline page

```sh
npm start -- export-html examples/g5c/anyagent/session.goals.json \
  --actions examples/g5c/anyagent/session.actions.jsonl \
  --out examples/g5c/anyagent/session.html --title "G5-C · AnyAgent"
```

Open the resulting HTML directly in a browser. It includes the goal diagram,
constraints, action timeline, searchable assignments and evidence locations.
`--events <events.jsonl>` embeds normalized raw events for action inspection;
without it the page shows action descriptions and recorded source locations.
`--presentation <presentation.json>` supplies reader-facing titles and typed detail
sections. Otherwise the existing goal titles and outcomes are used unchanged.
Export is deterministic and makes no model calls.

The command creates and registers `@tracemetis/html-export` through the plugin SDK's
`exporter` capability. The plugin writes through an injected `ArtifactStore`; the CLI
publishes the resulting artifact to `--out`. See the [plugin guide](plugins/html-export/README.md)
for the rendering rules and programmatic integration.

## User configuration

`tracemetis config` saves user defaults in `~/.tracemetis/config.json`. Use
`config <key> <value>` to set a value and `config <key>` to read it. The
`set`, `get`, `unset`, and `list` subcommands and the Git-style `--get`,
`--unset`, and `--list` forms are also available. The optional leading
`--global` selects the same user file. Source checkouts can run these commands
with `npm start -- config ...`.

```sh
tracemetis config engine anyagent
tracemetis config service team
tracemetis config service.team.type litellm
tracemetis config service.team.baseURL https://gateway.example.org
tracemetis config service.team.model team-default
tracemetis config service.team.apiKeyEnv TEAM_MODEL_KEY
tracemetis config --list
```

Set `TEAM_MODEL_KEY` in the environment before analysis. To store the key itself
in the JSON file, run `tracemetis config set --stdin service.team.apiKey` with
the value on standard input. For example, in Bash:

```bash
read -rs -p 'Gateway API key: ' team_key
printf '%s' "$team_key" | tracemetis config set --stdin service.team.apiKey
unset team_key
```

A literal key and an environment reference replace one another. Listing masks
literal keys. An explicit `config get service.team.apiKey` prints the value.
Writes request owner-only file permissions on POSIX.

`analyze-goals` applies the saved settings automatically. For each role, the
service selection order is its CLI flag, `--service`, its saved
`label_service` or `review_service`, then the saved shared `service`.
`--services <file>` supplies the endpoint definitions for that invocation.
The role's CLI model takes precedence over its saved `label_model` or
`review_model`, followed by the selected endpoint's `model`. Configure the
backend through `labeler` and `reviewer` (defaults: Claude and Codex).
Named endpoints are available with `engine anyagent`.

## Goal generation and checks

`analyze-goals` uses one incremental pipeline for complete files and growing
Claude Code/Codex logs. The core exports `goalBatches`, `analyzeGoalBatch` and
`checkGoals`. Each batch produces a delta over the existing goal tree, then
runs structural validation and independent semantic review. Stable goal IDs,
progress, pending assignments and change reasons carry forward between batches.

```sh
# Replay a completed file, publishing each batch and finalizing its short tail.
npm start -- analyze-goals claude-code examples/sdk-smoke/trace.jsonl \
  --engine anyagent --standards_dir examples/sdk-smoke/standards \
  --label_model claude-opus-5.5 --review_model gpt-6.1-sol \
  --run_dir /tmp/sdk-smoke/run --out /tmp/sdk-smoke/session.goals.json --finish

# Watch a running agent; Ctrl-C saves progress without declaring completion.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --label_model claude-opus-5.5 --review_model gpt-6.1-sol \
  --run_dir /tmp/live/run --out /tmp/live/session.goals.json --watch

# Once the agent has actually finished, resume with the same configuration.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --label_model claude-opus-5.5 --review_model gpt-6.1-sol \
  --run_dir /tmp/live/run --out /tmp/live/session.goals.json --resume --finish
```

Without `--watch` or `--finish`, the command processes the currently available
stable batches and returns. Temporary EOF never finalizes a tree. `--watch`
polls every 1,000 ms (`--poll_ms` changes this interval); `--finish` explicitly
marks the observed input as complete. Both file modes use the same natural
boundaries of 8–14 actions. A growing log retains the unstable last action and
short tail until a boundary or explicit finish. A finish-only update can resolve
pending judgments without adding an action. A late tool result can update an
already assigned action. Appending to a finished run reopens it.

`--resume --run_dir <directory>` restores the source cursor, buffered events,
goal tree and batch state. The reader verifies the previously consumed byte
prefix; append is allowed, rewriting/truncating consumed input is rejected.
Models, source path, standards and supplied `--material` files must match the
run manifest. Completed batches are reused; an interrupted attempt is retried.
A final semantic rejection can be repaired with a higher `--rounds` limit,
which includes its earlier rounds. Each batch writes a full prefix snapshot,
state, diff, change reasons, model calls and review rounds. The checkpoint
selects the committed attempts. The published `.state.json` distinguishes
`finished`, `accepted`, analyzed actions and buffered actions.

See [incremental analysis and recovery](docs/incremental-analysis.md) for the
artifact layout, EOF behavior and validation procedure.

### Agent backends and persistent sessions

`--engine anyagent` supports `--labeler` and `--reviewer` values `claude`, `codex`,
`pi` and `cursor`. Each batch starts a labeler; revisions continue its session.
Each review starts an independent session. The SDK profile disables tools,
interactive requests and project context. Claude, Pi and Cursor SDKs are installed
with the plugin. Codex needs `codex` on PATH with environment-free App Server
threads (tested with 0.167.2).

All analysis sessions use `~/.tracemetis/agents/<backend>/`:

| Directory         | Purpose                                                                           |
| ----------------- | --------------------------------------------------------------------------------- |
| `native/`         | Claude `CLAUDE_CONFIG_DIR`, Codex `CODEX_HOME`, Pi `agentDir`, Cursor `stateRoot` |
| `sessions/`       | AnyAgent snapshots and event journals, including Pi's complete session tree       |
| `workspaces/`     | Persistent empty SDK workspaces needed for resume                                 |
| `cli-workspaces/` | Workspaces for the CLI engine's individual calls                                  |

Cursor adds the AnyAgent session ID below `native/`. Pi stores conversation
history in `sessions/` instead of writing native Pi session files. Closing a
provider preserves the state and workspace. A programmatic
`AnyAgentModelProvider({ client, role: 'labeler', resumeSessionId })` can continue
a saved session with the same model, service and instructions. The session ID
is recorded in each call's `.agent.json`. `stateDirectory` overrides the
`~/.tracemetis` root for embedding/tests. Reviewers always start independently.

Environment overrides are passed only to the child process/SDK query; the host's
`process.env` is unchanged. The isolated native roots also select authentication
and configuration. Configure login in those roots or use environment credentials
or a named service. TraceMetis does not copy the user's login files. For example,
`CODEX_HOME="$HOME/.tracemetis/agents/codex/native" codex login` configures the
isolated Codex root. Keep the roots and workspaces when resuming.

`--services services.json` with `--label_service` / `--review_service` selects
named endpoints; saved `tracemetis config` settings also apply. Claude uses
Anthropic Messages, Codex uses Responses, and Pi supports Chat Completions and
Anthropic Messages. Cursor does not support custom endpoints. An explicit
model flag overrides the service's model. Example:

```json
{
  "team": {
    "type": "litellm",
    "baseURL": "https://gateway.example.org",
    "model": "team-default",
    "apiKey": { "env": "TEAM_MODEL_KEY" }
  }
}
```

The default `--engine cli` supports Claude and Codex. Every call starts an
independent process with tools/integrations disabled and persists native state
under the same isolated roots. The CLI engine supplies the request context on
each call. AnyAgent provides conversation continuation during labeler repairs.

Reported usage is required. Claude requests an output-token limit; all four
SDK backends and both CLI backends check output usage at completion. Input
usage is accounted after each response. The batch budget covers both labeling
and review. SDK metadata records run/session IDs and requested/reported model
identity when available; these are not gateway attestations. Failed backend
diagnostics are withheld. CI tests use local fixtures, without paid model calls.

Validate a candidate without making model calls:

```sh
npm start -- goals examples/g5c/session.actions.jsonl \
  --candidate examples/g5c/session.goals.json --out /tmp/session.goals.json
node tooling/audit-goal-run.mjs /tmp/sdk-smoke/session.goals.json
```

## Generate display text and detail cards

After accepting a goal snapshot, generate reader-facing content through AnyAgent
and export an offline page:

```sh
npm start -- generate-presentation examples/g5c/anyagent/session.goals.json \
  --actions examples/g5c/anyagent/session.actions.jsonl \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md \
  --client claude --model claude-opus-5.5 \
  --run_dir /tmp/g5c-presentation \
  --out /tmp/g5c.presentation.json --html /tmp/g5c.html
```

Use `--events <normalized-events.jsonl>` to supply raw evidence excerpts and
enable raw-log navigation in the page. `--service` / `--services` select a named
endpoint; saved `labeler`, `label_model`, `label_service` and `service` settings
also apply. This command always uses AnyAgent. Native SDK login/environment
credentials work as described above. `--concurrency` defaults to 3.

The display stage writes short titles, conclusions and version labels. Each node
then gets an independent agent conversation with three turns: reader questions,
fact card, and layout without changing any facts. Model calls and checks are
saved under `--run_dir`. To recover, rerun the same command with `--resume`;
completed nodes are reused, while partial nodes restart all three turns. The
original snapshot and attribution remain unchanged. See the
[presentation plugin](plugins/presentation/README.md) for schemas and limits.

## Structure

| Location               | Responsibility                                             |
| ---------------------- | ---------------------------------------------------------- |
| `packages/contracts`   | Framework-independent data and wire-format types           |
| `packages/core`        | Stage graph, ports and pipeline contracts                  |
| `packages/plugin-sdk`  | Extension points, configuration and lifecycle contracts    |
| `packages/runtime`     | Explicit registration and composition boundaries           |
| `packages/cli`         | The `tracemetis` executable                                |
| `plugins/template`     | Independently packaged, compile-checked authoring template |
| `plugins/trajectory`   | Claude Code and Codex sources and action grouping          |
| `plugins/local-store`  | Local file storage and revision-checked commits            |
| `plugins/presentation` | Short display text and three-turn node detail generation   |
| `plugins/html-export`  | Offline goal-tree page and evidence navigation             |
| `viewer`               | Boundary and requirements for a future viewer              |
| `schemas`              | Plan for runtime validation of external data               |
| `evals`                | Separate model-quality and reader-task evaluation plan     |
| `tests`                | Package boundaries, registry behavior and type contracts   |
| `tooling`              | Package dependency rules shared by tests and lint          |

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
