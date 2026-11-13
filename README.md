# TraceMetis

**Make sense of every agent run.**

TraceMetis is a modular TypeScript project for turning agent execution traces into
inspectable goal structures, evidence-backed summaries, and readable views.

## Current status

This branch supports trajectory processing and an offline model-backed goal-analysis
command. The general plugin host and viewer are still under development.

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
- Remaining analysis work includes presentation stages,
  the general stage runner, the plugin host and visualization.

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

## Goal generation and checks

The core exports `createGoalStage`, `goalRuleCheck`, `createGoalReview`, and
`analyzeGoals`. Supply a `ModelProvider`, model name, output token limit and
standards text (the goal definition plus labeling requirements; add `CHECK.md`
for the reviewer). The labeler sees actions, never reasoning or extracted intents.
The reviewer receives intent excerpts through `createActionIntentCheck`.
`analyzeGoals` records checks per round and stops on acceptance, a repair limit,
or no reduction in errors. It enforces call and reported token budgets and
requires provider usage accounting. Input usage is known after each call; a
concrete provider must enforce any hard pre-request input limit. Returned rejected
snapshots are inspectable and must not be committed as accepted results.

`@tracemetis/model-cli` uses existing `claude` and `codex` CLI authentication.
Every call starts a fresh process in an empty temporary directory, disables tools
and integrations, and does not resume a conversation. Claude reports the model
identity; Codex records the explicitly requested model because its JSONL protocol
does not report a resolved model. These identities are not attestations of a gateway
backend. Diagnostics are withheld to avoid exposing credentials.
See the [official Codex non-interactive documentation](https://developers.openai.com/codex/noninteractive)
for the JSONL invocation protocol.

### AnyAgent SDK sessions

Select `--engine anyagent` in incremental mode. Each batch starts a labeler
session in an empty workspace. Revisions continue that session. Every reviewer
call opens a fresh session. Claude uses the Claude Agent SDK. Codex requires
the `codex` executable on PATH with App Server support for environment-free
threads (tested with 0.167.2). Both use the selected backend's authentication.
For Claude gateway authentication, export `ANTHROPIC_BASE_URL` and
`ANTHROPIC_AUTH_TOKEN` in the calling environment. The text-only SDK profile
disables user/project settings. The original CLI engine remains the default.

Run the three-action fixture in a new output directory:

```sh
npm start -- analyze-goals claude-code examples/sdk-smoke/trace.jsonl \
  --engine anyagent --standards_dir examples/sdk-smoke/standards \
  --label_model claude-opus-5.5 --review_model gpt-6.1-sol \
  --out /tmp/sdk-smoke/session.goals.json
```

Use `--services services.json` with `--label_service <name>` and/or
`--review_service <name>` to select your own endpoints. Claude expects the
Anthropic Messages protocol, and Codex expects the Responses protocol.
The role's explicit model flag selects the model at that endpoint. Example
service file for a gateway serving both protocols:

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

Set `TEAM_MODEL_KEY` in the invoking process. Each call writes its supplied
request and effective prompt, normalized response, and SDK metadata to the batch
directory. The metadata contains the requested and reported model, token counts,
elapsed time, run and session identifiers, and the backend continuation ID when
available. Failed runs have an SDK status record. The synthetic example adds
a reviewer-only title vocabulary to exercise revision and independent re-review.

Run fresh labeling and independent review from raw events (no previous snapshot
or historical labels are loaded):

```sh
npm start -- analyze-goals claude-code examples/g5c/raw/session.jsonl \
  --out examples/g5c/session.goals.json --standards_dir . \
  --labeler claude --label_model claude-opus-5.5 \
  --reviewer codex --review_model gpt-6.1-sol --rounds 3 \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md
```

The default incremental mode follows the Python natural boundaries of 8–14
actions (the last batch may be shorter). Each labeler receives the previous
snapshot, progress, pending assignments, user messages, latest plan, ten prior
actions, and new actions with their intent excerpts. Explicit `--material` paths
should contain task references available at the outset. Each reviewer runs in a
fresh request. The last review sees the entire observed action stream.
`--rounds` counts the initial annotation and revisions **per batch**.
`--mode full` selects the former whole-session flow with reviewer-only intents.

A fresh run uses a new directory. To continue an interrupted incremental run, pass
`--resume --run_dir <same-directory>` with the original input, materials, and model
settings. Completed batches are verified and the incomplete attempt is archived
before its batch is retried. The next attempt can use a higher `--rounds` limit. `batches.json` records the inclusive one-based
ranges. Inside each `batch-NN/`, `snapshot.json` covers the entire prefix,
`state.json` records progress and pending assignments, `diff.json` records
computed changes, and `changes.json` gives the current action and reason for
revisiting prior judgments. The run keeps each candidate, check, model request,
raw response, and reported usage. Structural errors prevent handoff. Remaining
semantic issues are recorded and passed to the next batch. The published check
report and exit code describe the final candidate and the report lists historical
batch verdicts. These artifacts use local node IDs and action numbers in the
sidecars and canonical source references in the snapshot.

The Claude client sets its native output-token environment limit. Codex CLI has
no matching per-call flag: output usage is checked after completion. Reported
usage is required for budgets; missing usage is an error. CLI-reported zero token
counts are retained rather than estimated. No CI test makes a paid model call.

To validate an existing new-format candidate without model calls:

```sh
npm start -- goals examples/g5c/session.actions.jsonl \
  --candidate examples/g5c/session.goals.json --out /tmp/session.goals.json
```

`node tooling/g5c-goals.mjs` remains a historical migration utility, writing only
to `examples/g5c/legacy-replay/`. Its synthetic event IDs are not interchangeable
with raw-event IDs. It is not used by `analyze-goals`.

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
