# TraceMetis

**Make sense of every agent run.**

TraceMetis is a modular TypeScript project for turning agent execution traces into
inspectable goal structures, evidence-backed summaries, and readable views.

## Current status

This branch supports a complete offline command from a raw Claude Code or Codex
log to an interactive goal-tree page, using AnyAgent for model analysis. The
general plugin host and live viewer are still under development.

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
- Implemented goal analysis: one model call per batch answers with an `ops` block
  that the program applies and checks; problems go back to the same conversation
  for bounded fix rounds. User messages create or join root goals, and each batch
  ends with box names and results written to the rules in `incremental/NAMES.md`.
  The workflow follows [docs/MIGRATION.md](docs/MIGRATION.md).
- Implemented HTML export: an `exporter` plugin with a goal diagram, action timeline,
  attribution details and evidence navigation in a standalone offline page.
- Implemented presentation: box names and results from the goal run, followed by
  three turns per node for reader questions, fact cards and layout that preserves
  every fact.
- Implemented composition: `analyze` freezes inputs, runs incremental goal checks,
  generates presentation and exports HTML, with recovery across both model phases.
- Remaining analysis work includes the general stage runner, plugin host,
  live visualization and reader evaluation on held-out traces.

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

## Generate a complete page from a raw log

```sh
npm start -- analyze claude-code examples/g5c/raw/session.jsonl \
  --label_model claude-opus-5.5 \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md \
  --out /tmp/g5c-complete
```

Open `/tmp/g5c-complete/session.html`. The command includes action extraction,
incremental ops labeling with program checks and fix rounds, per-batch box
names, three-turn details, and offline HTML export with embedded raw events. Default
goal rules ship with the CLI; `--standards_dir <repo>` overrides them.

User Agent configuration and authentication apply by default. No TraceMetis
config file or model flag is required, so the command can be as short as `tracemetis analyze codex <rollout.jsonl> --out <directory>`.
All model stages use AnyAgent. Presentation inherits the labeler's client, model
and service; override with `--presentation_client`, `--presentation_model` or
`--presentation_service`. Authentication follows the current user’s Agent configuration
unless a named service is explicitly selected. The command validates all selected service/backend combinations
before starting model calls.

The output directory must be new. To continue an interrupted run, repeat the
same command with `--resume`. Accepted goal batches and completed cards are
reused; an incomplete card starts a fresh three-turn conversation. `--rounds`
(default 3) is one labeling call plus up to two fix rounds per batch, and `--retry_output_tokens 16000` can raise
the output cap for incomplete presentation jobs. A batch is committed even when
issues remain; its issues are recorded in `session.goals.check.json`. A final
batch left with issues is relabeled once per invocation, and if issues still
remain, the command stops before presentation. `Ctrl-C` cancels model work and releases run locks.

This is an offline analysis of the bytes captured at startup. Appends to the
original log during a run are excluded; analyze the new log in a new output
directory. Resume rejects changed inputs, materials, rules and model bindings.
For a running agent, use `analyze-goals --watch` instead.

| Output                                                                  | Contents                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `session.html`                                                          | Complete offline page                                               |
| `session.events.jsonl`, `session.actions.jsonl`                         | Normalized evidence and actions                                     |
| `session.goals.json`, `session.goals.check.json`, `session.goals.md`    | Final tree, checks and attribution report                           |
| `session.goals.labels.json`, `session.goals.display.json`               | Working labels and box names/results (`NAMES.md`)                   |
| `session.presentation.json`                                             | Box titles, conclusions and detail cards                            |
| `inputs/`                                                               | Fixed raw log, materials and rules used for this run                |
| `goals/`, `presentation/`                                               | Per-batch/per-node requests, responses, revisions and recovery data |
| `analysis.manifest.json`, `analysis.state.json`, `analysis.report.json` | Input/model identity, progress and final artifact hashes            |

Progress goes to stderr; stdout contains the final JSON summary. A `.running`
lock at each active level prevents competing writers. After an ungraceful
process kill, verify the recorded PID has stopped before removing stale locks
and resuming. `--state_dir` changes AnyAgent records and workspaces (default
`~/.tracemetis`), not the native Agent’s configuration/authentication directory.
Keep private SDK records outside the output directory. Named-service credentials
are kept out of the shared run manifest. Changes to user-managed native settings
are not frozen or detected by resume validation; actual model identities are
recorded when the SDK reports them. Runs from the earlier isolated-configuration
implementation need a new output directory.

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

TraceMetis uses the current user's Agent settings and authentication by default.
Claude loads user settings (including `~/.claude/settings.json`); Codex uses its
normal configuration and login. Existing `CLAUDE_CONFIG_DIR` / `CODEX_HOME`
environment values are respected. No credentials are copied and no native
configuration directory is redirected. Model names are omitted from SDK calls
unless explicitly configured. Analysis instructions, tool restrictions and
output budgets remain controlled by the pipeline.

[config.example.json](config.example.json) demonstrates all supported top-level
configuration fields and named endpoint settings. It is documentation, not an
active configuration: TraceMetis never loads this example automatically.
The example values are illustrative overrides, not application defaults.

To use only the Agent's system settings, omit `~/.tracemetis/config.json` or keep
that user file as `{}`. To configure overrides, copy the example, then remove
fields you do not want to override and fill the remaining endpoint placeholders
before running analysis:

```sh
mkdir -p ~/.tracemetis
cp -n config.example.json ~/.tracemetis/config.json
chmod 600 ~/.tracemetis/config.json
```

The copy command preserves an existing user configuration; merge only the fields
you want to change if the file already exists.

| Field                     | Meaning                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- |
| `engine`                  | `anyagent` or `cli`; the complete `analyze` command always uses AnyAgent          |
| `labeler`                 | Agent backend for labeling and naming                                             |
| `label_model`             | Model override; takes precedence over the selected service's model                |
| `service`                 | Shared named service, used when no role-specific service is selected              |
| `label_service`           | Labeler's named service; takes precedence over `service`                          |
| `services.<name>.type`    | `anthropic-compatible`, `openai-compatible`, or `litellm`                         |
| `services.<name>.baseURL` | Endpoint URL                                                                      |
| `services.<name>.model`   | Default model for this service                                                    |
| `services.<name>.apiKey`  | API key string, or an environment reference such as `{ "env": "CLAUDE_API_KEY" }` |

Only set fields you want to override. For example, these change model selection
while keeping the user's existing endpoint and authentication:

```sh
npm start -- config label_model claude-opus-5.5
```

The retired `reviewer`, `review_model` and `review_service` keys are ignored.

To explicitly replace the model service, use
[config.services.example.json](config.services.example.json) as a reference and
fill the selected service's `baseURL`, `apiKey` and `model`. Claude requires
Anthropic Messages; Codex requires Responses. API keys may instead reference an
environment variable: `"apiKey": { "env": "CLAUDE_API_KEY" }`. Service definitions
have no effect until `service` or `label_service` selects them.
An incomplete selected service fails explicitly; it does not fall back to native
login. JSON comments are not supported.

Run G5-C using the user-configured agents:

```sh
npm start -- analyze claude-code examples/g5c/raw/session.jsonl \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md \
  --out /tmp/g5c-complete
```

If Claude reports `Not logged in`, check the launching user's Claude login and
settings, or the explicitly selected service. A `--label_model` flag selects a
model without changing authentication. Changing a failed run's selected service
requires a new output directory; rotating its API key alone permits `--resume`.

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

`analyze` and `analyze-goals` apply the saved settings automatically. The labeler's
service selection order is `--label_service`, `--service`, the saved
`label_service`, then the saved shared `service`.
`--services <file>` supplies the endpoint definitions for that invocation.
`--label_model` takes precedence over the saved `label_model`, followed by the
selected endpoint's `model`. When none is set, the backend chooses its
user-configured model; TraceMetis does not send a replacement. Configure the
backend through `labeler` (default: Claude). The namer uses the labeler's
backend, model and service.
Named endpoints are available with `engine anyagent`; the complete `analyze`
command always uses AnyAgent, regardless of the saved engine setting.

## Goal generation and checks

`analyze-goals` uses one incremental pipeline for complete files and growing
Claude Code/Codex logs. The core exports `goalBatches`, `analyzeGoalBatch` and
`checkGoals`. Each batch gets `batch.md` (the tree so far, new actions, actions
with updated evidence and pending ones) and answers with one `ops` block. The
program applies the ops, runs the label checks from `REQUIREMENTS.md` and sends
hard issues back to the same conversation for up to `--rounds - 1` fix rounds.
A failed or empty answer is retried in a fresh conversation. User messages are
decided first: the first one creates root `g1`, and later ones join an existing
root or start a new one. After each batch, `nameBatch` writes box names and
results to `display.json` and checks them against `NAMES.md` (`--no_names` skips
this). Stable goal IDs, progress, pending labels and change reasons carry
forward between batches.
The CLI publishes both `session.actions.jsonl` and `session.events.jsonl` from
the same accepted batch input for downstream presentation/export.

```sh
# Replay a completed file, publishing each batch and finalizing its short tail.
npm start -- analyze-goals claude-code examples/sdk-smoke/trace.jsonl \
  --engine anyagent --standards_dir examples/sdk-smoke/standards \
  --label_model claude-opus-5.5 \
  --run_dir /tmp/sdk-smoke/run --out /tmp/sdk-smoke/session.goals.json --finish

# Watch a running agent; Ctrl-C saves progress without declaring completion.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --label_model claude-opus-5.5 \
  --run_dir /tmp/live/run --out /tmp/live/session.goals.json --watch

# Once the agent has actually finished, resume with the same configuration.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --label_model claude-opus-5.5 \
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
A final batch left with issues is relabeled once per invocation. Each batch
writes `batch.md`, the ops and each fix round, working labels, a full prefix
snapshot, progress, diff, change reasons, names and model calls. The checkpoint
selects the committed attempts. The published `.state.json` distinguishes
`finished`, `accepted`, analyzed actions and buffered actions.

See [incremental analysis and recovery](docs/incremental-analysis.md) for the
artifact layout, EOF behavior and validation procedure.

### Agent backends and persistent sessions

`--engine anyagent` supports `--labeler` values `claude`, `codex`, `pi` and
`cursor`. Each batch starts a labeler; fix rounds continue its session. Naming
runs in its own session. With Claude on user settings, the SDK system prompt is
not delivered, so the instructions are placed in a `<system>` block at the top
of the first prompt instead (`inlineInstructions`). The SDK profile disables tools,
interactive requests and project context. Claude, Pi and Cursor SDKs are installed
with the plugin. Codex needs `codex` on PATH with environment-free App Server
threads (tested with 0.167.2).

AnyAgent records and workspaces use `~/.tracemetis/agents/<backend>/`:

| Directory         | Purpose                                                                     |
| ----------------- | --------------------------------------------------------------------------- |
| `sessions/`       | AnyAgent snapshots and event journals, including Pi's complete session tree |
| `workspaces/`     | Persistent empty SDK workspaces needed for resume                           |
| `cli-workspaces/` | Workspaces for the CLI engine's individual calls                            |

Native configuration, authentication and transcripts follow each Agent's own
locations. Closing a provider preserves sessions and workspaces. A programmatic
`AnyAgentModelProvider({ client, role: 'labeler', resumeSessionId })` can continue
a saved session with the same model override, service and instructions. Keep the
native session data as well as the AnyAgent records for recovery. The session ID
is recorded in each call's `.agent.json`. `stateDirectory` changes the AnyAgent
record/workspace root only.

Claude user settings are enabled through AnyAgent's SDK loader; its default
isolation behavior is unchanged for other applications. Selecting an explicit
named service disables Claude user settings for that call and uses the service's
credentials. Child environment overrides never mutate the host's `process.env`.

`--services services.json` with `--label_service` selects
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

The default engine is AnyAgent. The optional `--engine cli` supports Claude and
Codex and also inherits user configuration. Every call starts an independent
process and supplies the request context again. AnyAgent provides conversation
continuation during labeler fix rounds.

Reported usage is required. Claude requests an output-token limit; all four
SDK backends and both CLI backends check output usage at completion. Input
usage is accounted after each response. The run budget covers labeling, user-turn
decisions and naming. SDK metadata records run/session IDs and requested/reported model
identity when available; these are not gateway attestations. Known authentication
and usage failures have safe diagnostic messages in the CLI and `.agent.json`.
Raw transport errors and failed model output stay in the private SDK journal;
the CLI reports its path. CI tests use local fixtures, without paid model calls.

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

Without `--display`, the display stage writes short titles, conclusions and
version labels. `--display <display.json>` (passed by `analyze`) takes box names
and results from the goal run instead and skips that stage. Each node then gets an independent agent conversation with three turns: reader questions,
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
| `plugins/presentation` | Display text from names and three-turn node details        |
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
