# TraceMetis

**Make sense of every agent run.**

TraceMetis is a modular TypeScript project for turning agent execution traces into
inspectable goal structures, evidence-backed summaries, and readable views.

## Current status

This branch supports a local web app that finds Claude Code, Codex, Cursor and WorkBuddy sessions,
analyzes completed or still-running ones and shows each goal tree as it is built,
plus a complete command from a raw log to an offline page with timeline replay.
Model analysis uses AnyAgent. The general plugin host is still under development.

- Implemented infrastructure: npm workspaces, strict TypeScript builds, a small
  explicit plugin registry, CLI help/version, and architecture checks.
- Implemented trajectory processing: Claude Code, Codex, Cursor and WorkBuddy JSONL source plugins,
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
  For long runs, the labeler sees a folded tree and a working brief whose size
  does not grow with the run, and quiet subtrees with structural problems are
  consolidated in one call. The workflow follows [docs/MIGRATION.md](docs/MIGRATION.md)
  and [docs/MIGRATION_ZOOM.md](docs/MIGRATION_ZOOM.md).
- Implemented the web app (`tracemetis serve`): consent-gated local session scan,
  batch analyses of selected sessions, live trees for running agents with change
  effects and budgeted folding, timeline replay, and a visual configuration editor.
  The same viewer exports as a self-contained page.
- Implemented presentation: box names and results from the goal run, followed by
  three turns per node for reader questions, fact cards and layout that preserves
  every fact.
- Implemented composition: `analyze` freezes inputs (or follows a live log with
  `--watch`), runs incremental goal checks, generates presentation and exports HTML,
  with recovery across both model phases.
- Remaining analysis work includes the general stage runner, plugin host
  and reader evaluation on held-out traces.

## Development

Use Node.js 24+ and npm 11+. AnyAgent lives in the
[`plugins/anyagent`](plugins/anyagent/README.md) workspace; `npm ci` needs no
private repository access.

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

## Browse and analyze sessions in the web app

```sh
npm run serve              # builds, then tracemetis serve
npm run serve -- --port 9000 --open
```

The command prints a local address; open it in a browser. Press `Ctrl+C` to stop
the service. The first visit opens the home page, which names the folders a scan reads
and scans them on **Scan this computer**. The scan runs on this computer, makes no model
calls and uploads nothing; it converts every Claude Code, Codex, Cursor and WorkBuddy session
into TraceMetis events and actions under `~/.tracemetis/sessions`. To convert one log
instead, choose **Import a single file** and type its path; the field completes folder and
file names as you type. The home page
also lists the agents analyses can run on, whether each is logged in, and the model providers,
which it adds, edits and removes.

Cursor agent transcripts (`~/.cursor/projects/<workspace>/agent-transcripts/`) record
requests, replies and tool calls but no tool output, record IDs or clock times. Their
actions therefore carry no results, user requests are timed to the minute from the
harness's stamp, and the workspace is recovered from the project folder name. A side chat
under `subagents/` starts with a copy of its parent's conversation; that copy is skipped,
so a side chat shows only its own requests.

WorkBuddy keeps each conversation in `~/.workbuddy/projects/<project>/<id>.jsonl`
(`WORKBUDDY_CONFIG_DIR` moves the folder). The request is the text inside `<user_query>`;
reminders, task notices and compaction summaries sent as user messages are kept as
context, and a tool counts as failed when it reports an error or a nonzero exit code.
Subagent logs under `<id>/subagents/` are not listed; import one by path to see it alone.

Sessions on another computer are read over SSH. **Scan an SSH host** on the home page, or
the location next to **Rescan** on the Sessions page, lists the hosts that `~/.ssh/config`
names (following `Include`; wildcard patterns are left out). The location is a search field:
typing filters the hosts by alias and by `user@hostname`, fuzzily, so a long list stays
usable. A scan of a host lists the same
agent folders there, honoring that host's `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and
`WORKBUDDY_CONFIG_DIR`, copies the logs to `~/.tracemetis/remote/<host>/<path on the host>`
and converts them here, so their actions, analyses and live follow work as for local logs.
A rescan copies only what was appended, after checking that the bytes before it are
unchanged; a log rewritten in place is copied again. In **Add a session file**, the list
before the path chooses **Local** or a host, and the path completes on that host. ssh runs
without prompts, so the host must accept your key or SSH agent and be in `known_hosts`; a
configuration with `ControlMaster`/`ControlPath` shares its connections, so a login made in a
terminal serves TraceMetis too. The host needs only a POSIX shell and the usual file tools;
nothing on it changes. Cursor keeps the names of remote chats in the app on this computer,
and the workspace is found on the host.

Select one, several or all sessions, then choose **Analyze** for completed logs or
**Watch live** for an agent that is still running; a session that already has a tree goes on
from it instead of starting over. Each block appears when its batch
is committed; changed, moved and removed blocks are marked briefly, and large trees
fold to fit the canvas. The start dialog asks whether to write every block's detail card;
without them, the analysis page writes the cards of the whole tree, or of one selected block,
when you ask. A finished analysis replays batch by batch and exports as
one HTML file. **Settings**, the gear in the header, edits `~/.tracemetis/config.json`
without showing stored API keys. The [web plugin guide](plugins/web/README.md) describes the viewer,
folding, effects and the service's security rules.

The same operations are available on the command line:

```sh
tracemetis sessions scan                       # running it grants the scan consent
tracemetis sessions scan --ssh <host>          # a host of ~/.ssh/config, copied and converted here
tracemetis sessions import <session.jsonl>     # one log; --format claude-code|codex|cursor
tracemetis sessions import --ssh <host> '~/…/session.jsonl'
tracemetis sessions follow <session-id>        # continue its analysis by itself; unfollow stops
tracemetis sessions list [--json]
tracemetis export <analysis-directory> [--out page.html] [--title <title>]
```

While `serve` runs, these commands delegate to it, so the web app shows their results.
Analyses started from the web app live in `~/.tracemetis/analyses/`.

## Generate a complete page from a raw log

```sh
npm start -- analyze claude-code examples/g5c/raw/session.jsonl \
  --model claude-opus-5.5 \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md \
  --out /tmp/g5c-complete
```

While the command runs it prints `Watch the tree being built: <address>`. If
`tracemetis serve` is running, the analysis appears in its app; otherwise a temporary
viewer starts and closes when the analysis ends (`--no_serve` turns this off,
`--port` picks its port). Afterwards open `/tmp/g5c-complete/session.html`. The
command includes action extraction, incremental ops labeling with program checks
and fix rounds, per-batch box names, three-turn details, and an offline page with
timeline replay and embedded raw events. Default goal rules ship with the CLI;
`--standards_dir <repo>` overrides them.

User Agent configuration and authentication apply by default. No TraceMetis
config file or model flag is required, so the command can be as short as `tracemetis analyze codex <rollout.jsonl> --out <directory>`.
All model stages use AnyAgent. Each [stage](#stages-agents-and-models) can run on its own
agent, provider, model and effort (`--label_agent`, `--present_model`, …; `--agent`,
`--provider`, `--model` and `--effort` set every stage). Authentication follows the current
user’s Agent configuration unless a provider is chosen. The command validates every stage's agent, model and
provider before starting model calls.

Goal names, conclusions and detail cards are written in English by default. `--language zh`
writes them in Chinese, and `tracemetis config language zh` makes Chinese the default. A
resumed analysis keeps the language it started with; analyses made before this option
existed are Chinese.

Every block gets a detail card once the tree is finished, three model calls each. `--no_details`
starts an analysis without them, and `tracemetis config details none` makes that the default;
the page then shows names and conclusions only. `--details <id>` asks for the card of one goal
or constraint (`g3`, `c1`, repeatable) and `--details all` for every block, also in later
batches. A resumed analysis keeps the cards it asked for, records new ones in
`analysis.manifest.json`, and writes again those whose block changed. `--resume --details_only`
writes the cards asked for without reading the log or analyzing new actions:

```sh
tracemetis analyze codex <rollout.jsonl> --out <directory> --resume --details_only --details g3
```

The output directory must be new. To continue an interrupted run, repeat the
same command with `--resume`. Accepted goal batches and completed cards are
reused; an incomplete card starts a fresh three-turn conversation. `--rounds`
(default 3) is one labeling call plus up to two fix rounds per batch, and `--retry_output_tokens 16000` can raise
the output cap for incomplete presentation jobs. `--batch_min`/`--batch_max`
(default 22/34), `--compact_window` (default 36) and `--no_reorg` are passed to
goal analysis, described [below](#goal-generation-and-checks). A batch is committed even when
issues remain; its issues are recorded in `session.goals.check.json`. Issues left in the
final batch do not hold up presentation. `Ctrl-C` cancels model work and releases run locks.

The run reads its own copy of the log, `inputs/session.jsonl`. Lines the agent appends to
the original are added to the copy when the run reaches the end of it, and again at each
`--resume`. A resume of a complete analysis whose log has grown therefore labels only the new
actions and writes new cards only for nodes whose content changed. A last line that is still
being written waits for the next read. Cursor rewrites its transcripts now and then: it
drops lines it had written twice and moves the turn-end marker and harness context to the
newest turn. The copy keeps its lines and takes only what follows them, so such a rewrite
does not count as a change. Any other rewrite of lines the copy holds stops the resume and
leaves the analysis as it was. Resume also rejects changed materials, rules and model
bindings.

For an agent that is still running, add `--watch`: the copy is brought up to the log at each
poll (`--poll_ms`, default 1000), and batches are added as it grows. `Ctrl+C`
stops watching and keeps the progress. Once the agent has ended, run the same
command with `--resume --finish` to label the final batch and write the detail
cards. Live analyses started before this change read the log in place and keep doing so.

| Output                                                                  | Contents                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `session.html`                                                          | Offline page: tree, details and timeline replay                     |
| `session.events.jsonl`, `session.actions.jsonl`                         | Normalized evidence and actions                                     |
| `session.goals.json`, `session.goals.check.json`, `session.goals.md`    | Final tree, checks and attribution report                           |
| `session.goals.labels.json`, `session.goals.display.json`               | Working labels and box names/results (`NAMES.md`)                   |
| `session.presentation.json`                                             | Box titles, conclusions and detail cards                            |
| `inputs/`                                                               | Copy of the raw log, materials and rules used for this run          |
| `goals/`, `presentation/`                                               | Per-batch/per-node requests, responses, revisions and recovery data |
| `analysis.manifest.json`, `analysis.state.json`, `analysis.report.json` | Input/model identity, progress and final artifact hashes            |

Progress goes to stderr; stdout contains the final JSON summary. A `.running`
lock at each active level prevents competing writers. After an ungraceful
process kill, verify the recorded PID has stopped before removing stale locks
and resuming. `--state_dir` changes AnyAgent records and workspaces (default
`~/.tracemetis`), not the native Agent’s configuration/authentication directory.
Keep private SDK records outside the output directory. Provider credentials
are kept out of the shared run manifest. Changes to user-managed native settings
are not frozen or detected by resume validation; actual model identities are
recorded when the SDK reports them. Runs from the earlier isolated-configuration
implementation need a new output directory.

## Export an analysis as an offline page

```sh
npm start -- export /tmp/g5c-complete --out /tmp/g5c.html --title "G5-C"
```

`export` rewrites the page of an analysis directory (`analyze` output or one under
`~/.tracemetis/analyses/`). The page holds the tree, detail cards, raw events and every
committed batch, so the timeline replays how the tree was built. It opens from disk and
loads nothing from the network. An unfinished analysis exports the tree committed so
far, with the detail cards written so far. Export is deterministic and makes no model calls. Programs can render the same page
with `renderExport` or the `tracemetis.web-export` exporter plugin; see the
[web plugin guide](plugins/web/README.md#static-export).

## User configuration

TraceMetis uses the current user's Agent settings and authentication by default.
Claude loads user settings (including `~/.claude/settings.json`); Codex uses its
normal configuration and login. Existing `CLAUDE_CONFIG_DIR` / `CODEX_HOME`
environment values are respected. No credentials are copied and no native
configuration directory is redirected. Model names are omitted from SDK calls
unless explicitly configured. Analysis instructions, tool restrictions and
output budgets remain controlled by the pipeline.

[config.example.json](config.example.json) demonstrates all supported top-level
configuration fields and providers. It is documentation, not an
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

### Stages, agents and models

Turning a log into actions is mechanical. The model work has four stages:

| Stage      | Work                                                           |
| ---------- | -------------------------------------------------------------- |
| `label`    | Group each batch of actions into goals, including user turns   |
| `organize` | Consolidate quiet subtrees                                     |
| `name`     | Write the box names and results                                |
| `present`  | Write the detail cards (`analyze` and `generate-presentation`) |

Each stage uses an agent (`claude`, `codex`, `pi` or `cursor`) and, optionally, a
provider, a model name and a thinking effort. A provider is an endpoint: protocol, address
and API key. A model without a provider runs on the agent's own login.

| Field                       | Meaning                                                           |
| --------------------------- | ----------------------------------------------------------------- |
| `engine`                    | `anyagent` or `cli`; the complete `analyze` command uses AnyAgent |
| `agent.client`              | Default agent for every stage (default: Claude)                   |
| `agent.provider`            | Default provider; omit to use the agent's own login               |
| `agent.model`               | Default model name sent to the agent; any name is accepted        |
| `agent.effort`              | `low`, `medium` or `high`; replaces the pipeline's efforts        |
| `stages.<stage>.*`          | The same four fields for one stage                                |
| `providers.<name>.protocol` | `anthropic-compatible`, `openai-compatible`, or `litellm`         |
| `providers.<name>.baseURL`  | Endpoint address                                                  |
| `providers.<name>.apiKey`   | API key string, or `{ "env": "VARIABLE" }`                        |

Each stage takes its settings from, in order: the stage's flags (`--label_agent`,
`--label_provider`, `--label_model`, `--label_effort`, and the same for `organize`, `name`
and `present`), the shared flags (`--agent`, `--provider`, `--model`, `--effort`), the saved
`stages.<stage>`, then the saved `agent`. The agent and the effort are each taken from the
first place that sets them. A provider and its model go together: they come from the first
place that sets either, so a stage that names only a model runs it on the agent's own login
even when the default has a provider, and a provider needs a model name. Without any model,
the agent chooses its user-configured model; TraceMetis does not send a replacement.

Without a model effort, the pipeline picks one per request (high for labeling and
consolidation, low for user turns and naming, medium for naming fixes). Only Claude and
the Codex CLI honor efforts. Claude requires Anthropic Messages providers; Codex requires
Responses. An incomplete or incompatible provider fails before any model call; it does
not fall back to native login. Old files with `labeler`, `label_model`, `service`,
`label_service` and `services` are read as providers and the default agent. The removed
`models` section of named model configurations is still read: an agent or stage that named
one takes over its provider, model and effort. The next write saves the new form. The retired `reviewer`, `review_model` and
`review_service` keys are ignored. JSON comments are not supported.

Settings in `tracemetis serve` edits the same file. Each row of its agents table,
the default and every stage, has an agent, a provider, a model name and a thinking effort.
Choosing a provider asks it for its models (`GET /v1/models`, with Anthropic or bearer
authentication) when the provider supports it, and **Discover models** asks again; the model
field then offers them as well as taking typed text. A model name that is not listed can still be
typed. Stored API keys are never sent back to the page.

### Command-line configuration

`tracemetis config` saves user defaults in `~/.tracemetis/config.json`. Use
`config <key> <value>` to set a value and `config <key>` to read it. The
`set`, `get`, `unset`, and `list` subcommands and the Git-style `--get`,
`--unset`, and `--list` forms are also available. The optional leading
`--global` selects the same user file. Source checkouts can run these commands
with `npm start -- config ...`.

```sh
tracemetis config provider.team.protocol litellm
tracemetis config provider.team.baseURL https://gateway.example.org
tracemetis config provider.team.apiKeyEnv TEAM_MODEL_KEY
tracemetis config model.opus.provider team
tracemetis config model.opus.model claude-opus-5.5
tracemetis config model.quick.model claude-haiku-5    # the agent's own login
tracemetis config model.quick.effort low
tracemetis config agent.model opus
tracemetis config stage.name.model quick
tracemetis config stage.present.client codex
tracemetis config language zh                         # en (default) or zh
tracemetis config details none                        # all (default) or none: cards on request
tracemetis config theme dark                          # auto (default), light or dark web pages
tracemetis config concurrency.scan 16                 # session logs a scan converts at once: 8 (default), up to 32
tracemetis config concurrency.analyses 4              # web service analyses run at once: 2 (default), up to 8
tracemetis config --list
```

The General section of the web service's Settings edits both numbers. Followed live
sessions always run and do not count toward `concurrency.analyses`. When several sessions
are selected, the Sessions page can choose another number for that batch.

Set `TEAM_MODEL_KEY` in the environment before analysis. To store the key itself
in the JSON file, run `tracemetis config set --stdin provider.team.apiKey` with
the value on standard input. For example, in Bash:

```bash
read -rs -p 'Gateway API key: ' team_key
printf '%s' "$team_key" | tracemetis config set --stdin provider.team.apiKey
unset team_key
```

A literal key and an environment reference replace one another. Listing masks
literal keys. An explicit `config get provider.team.apiKey` prints the value.
Writes request owner-only file permissions on POSIX.

Run G5-C using the user-configured agents:

```sh
npm start -- analyze claude-code examples/g5c/raw/session.jsonl \
  --material examples/g5c/materials/BRIEF.md \
  --material examples/g5c/materials/research-refine-pipeline_SKILL.md \
  --out /tmp/g5c-complete
```

If Claude reports `Not logged in`, check the launching user's Claude login and
settings, or the chosen provider. A model flag without a provider selects a model without
changing authentication. Changing a failed run's agents,
models or provider addresses requires a new output directory; rotating an API key
alone permits `--resume`.

### Budgets

Each invocation stops making model calls once it reaches a limit. `budgets.goals` applies
to each caller of a goal batch (its labeling with user turns, a consolidation, or its
naming); `budgets.presentation` applies to one run of the detail cards. Unset fields keep
the defaults:

| Field             | `goals`        | `presentation` |
| ----------------- | -------------- | -------------- |
| `maxModelCalls`   | 40             | 400            |
| `maxInputTokens`  | 4 000 000      | 6 000 000      |
| `maxOutputTokens` | 400 000        | 500 000        |
| `maxRepairRounds` | `--rounds` − 1 | 1              |

```sh
tracemetis config budget.presentation.maxInputTokens 12000000
```

The Budgets section of the web service's Settings edits the same fields; an empty field
keeps the default.

Budgets are not part of a run's manifest, and a resumed run starts with a fresh budget.
When the cards stop with "Presentation model budget exhausted", raise the limit and
resume: accepted cards are reused.

### Progress

`analyze` and `analyze-goals` print each step to stderr, for example
`Batch 3: grouping actions 61–92 of 128 into goals (60 analyzed).`, then the
organizing and naming steps and `Batch 3 done: 92 of 128 actions analyzed, 17 goals.`
The published `.state.json` carries the same position as `current`
(`{stage, from, to}`) and the agents of each stage, so the web app shows the step,
the action count and the agents and models in use. While the detail cards are written,
`analysis.state.json` carries `details` (`{done, total, failed}`) and the page shows
"Writing node details 12 of 110…". Each card appears as soon as it is accepted; nodes without one keep their tree title and conclusion and are marked 详情生成中 (详情未生成 once the run has stopped). Nodes whose card was not asked for are not marked; the analysis page offers to write it.

## Goal generation and checks

`analyze-goals` uses one incremental pipeline for complete files and growing
Claude Code/Codex logs. The core exports `goalBatches`, `analyzeGoalBatch` and
`checkGoals`. Each batch gets `batch.md` (the tree so far, new actions, actions
with updated evidence and pending ones) and answers with one `ops` block at high
effort. The program applies the ops, runs the label checks from `REQUIREMENTS.md`
and sends hard issues back to the same conversation for up to `--rounds - 1` fix
rounds. A failed, empty or timed-out (240 s) answer is retried in a fresh
conversation. User messages are decided first, at low effort: the first one
creates root `g1`, and later ones join an existing root or start a new one. After
each batch, `nameBatch` writes box names and results to `display.json` and checks
them against `NAMES.md` (`--no_names` skips this). Stable goal IDs, progress,
pending labels and change reasons carry forward between batches.

Long runs keep each request about the same size:

- **Folded tree.** Branches advanced in the last 36 actions are shown in full,
  quiet subtrees take one line, and superseded old roots are archived.
  `--compact_window <n>` changes the window; `0` shows the whole tree.
- **Working brief.** A memo the labeler keeps with the `brief` op, digests of the
  governing documents and the latest structured messages. Documents and their
  one-line outlines are rebuilt from the log's tool calls, not read from disk.
  The labeler can unfold a folded subtree with `reopen`.
- **Pending expiry.** A pending action is marked expired after 24 actions and
  settled on its current goal after 40.
- **Consolidation.** A quiet subtree with structural problems, such as six or more
  flat children, is reorganized in one tool-free call. The program rejects
  changes outside the subtree or new issues, allows one fix round and otherwise
  rolls back. `--no_reorg` turns this off.
- **Naming.** Above 22 goals, the namer sees only the boxes to write with their
  ancestors, siblings and children.
  The CLI publishes both `session.actions.jsonl` and `session.events.jsonl` from
  the same accepted batch input for downstream presentation/export.

```sh
# Replay a completed file, publishing each batch and finalizing its short tail.
npm start -- analyze-goals claude-code examples/sdk-smoke/trace.jsonl \
  --engine anyagent --standards_dir examples/sdk-smoke/standards \
  --model claude-opus-5.5 \
  --run_dir /tmp/sdk-smoke/run --out /tmp/sdk-smoke/session.goals.json --finish

# Watch a running agent; Ctrl-C saves progress without declaring completion.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --model claude-opus-5.5 \
  --run_dir /tmp/live/run --out /tmp/live/session.goals.json --watch

# Once the agent has actually finished, resume with the same configuration.
npm start -- analyze-goals codex /path/to/rollout.jsonl \
  --standards_dir . --model claude-opus-5.5 \
  --run_dir /tmp/live/run --out /tmp/live/session.goals.json --resume --finish
```

Without `--watch`, the command treats the available input as complete, labels it
to the end and finalizes the tree, as `--finish` does. `--watch`
polls every 1,000 ms (`--poll_ms` changes this interval) and never finalizes;
`--finish` explicitly marks the observed input as complete. Both file modes use the same natural
boundaries of 22–34 actions (`--batch_min`, `--batch_max`); an error-free wait,
clock or quota probe counts as a quarter action. A growing log retains the
unstable last action and short tail until a boundary or explicit finish. A finish-only update can resolve
pending judgments without adding an action. A late tool result can update an
already assigned action. Appending to a finished run reopens it.

`--resume --run_dir <directory>` restores the source cursor, buffered events,
goal tree and batch state. The reader verifies the previously consumed byte
prefix; append is allowed, rewriting/truncating consumed input is rejected.
Models, source path, standards, supplied `--material` files, batch limits, the
folding window and the consolidation setting must match the run manifest. Runs
made before manifest version 6 need a new run directory.
Completed batches are reused, the final one even with issues left; an
interrupted attempt is retried. Each batch
writes `batch.md`, the ops and each fix round, working labels, a full prefix
snapshot, progress, diff, change reasons, consolidations, names and model calls. The checkpoint
selects the committed attempts. The published `.state.json` distinguishes
`finished`, `accepted`, analyzed actions and buffered actions.

See [incremental analysis and recovery](docs/incremental-analysis.md) for the
artifact layout, EOF behavior and validation procedure.

### Agent backends and persistent sessions

`--engine anyagent` supports the agents `claude`, `codex`, `pi`, `cursor` and
`codebuddy`. Each batch starts a labeler; fix rounds continue its session. Naming
and each consolidation run in their own sessions with their stage's agent and
model. Each request carries a reasoning effort (see [stages](#stages-agents-and-models)).
Claude applies it through the SDK and the CLI's `--effort`, CodeBuddy through the
`--effort` of each turn's session, and the Codex CLI through `model_reasoning_effort`;
the other SDK backends keep their configured effort. With Claude on user settings,
the SDK system prompt is not delivered, so the instructions are placed in a `<system>`
block at the top of the first prompt instead (`inlineInstructions`). The SDK profile
disables tools, interactive requests and project context. Claude, Pi, Cursor and
CodeBuddy SDKs are installed with the plugin. Codex needs `codex` on PATH with
environment-free App Server threads (tested with 0.167.2).

CodeBuddy runs the CodeBuddy Code SDK (`@tencent-ai/agent-sdk`) with your CodeBuddy
login and `CODEBUDDY_CONFIG_DIR` (default `~/.codebuddy`), where its transcripts stay.
The instructions replace its system prompt; no tools, MCP servers, settings or
`CODEBUDDY.md` memory reach the session.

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
provider disables Claude user settings for that call and uses the provider's
credentials. Child environment overrides never mutate the host's `process.env`.

Providers come from the saved configuration. Claude uses Anthropic
Messages, Codex uses Responses, CodeBuddy uses Chat Completions, and Pi supports
Chat Completions and Anthropic Messages. Cursor does not support custom endpoints.

The default engine is AnyAgent. The optional `--engine cli` supports Claude and
Codex and also inherits user configuration. Every call starts an independent
process and supplies the request context again. AnyAgent provides conversation
continuation during labeler fix rounds.

Reported usage is required. Claude and CodeBuddy request an output-token limit; all
five SDK backends and both CLI backends check output usage at completion. Input
usage is accounted after each response. The run budget covers labeling, user-turn
decisions, consolidation and naming. A call that takes longer than 240 seconds
fails and is retried. SDK metadata records run/session IDs and requested/reported model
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
  --agent claude --model claude-opus-5.5 \
  --run_dir /tmp/g5c-presentation \
  --out /tmp/g5c.presentation.json --html /tmp/g5c.html
```

Use `--events <normalized-events.jsonl>` to supply raw evidence excerpts and
enable raw-log navigation in the page. `--agent` and `--model` override the saved
`present` stage, which falls back to the saved default agent. This command always uses AnyAgent. Native SDK login/environment
credentials work as described above. `--concurrency` defaults to 3. `--details <id>`
(repeatable) writes the cards of these goals and constraints only, and `--no_details` writes
none; the other nodes keep their display text.

Without `--display`, the display stage writes short titles, conclusions and
version labels. `--display <display.json>` (passed by `analyze`) takes box names
and results from the goal run instead and skips that stage. Each node then gets an independent agent conversation with three turns: reader questions,
fact card, and layout without changing any facts. Model calls and checks are
saved under `--run_dir`. To recover, rerun the same command with `--resume`;
completed nodes are reused, while partial nodes restart all three turns. The
original snapshot and attribution remain unchanged. See the
[presentation plugin](plugins/presentation/README.md) for schemas and limits.

## Structure

| Location               | Responsibility                                                               |
| ---------------------- | ---------------------------------------------------------------------------- |
| `packages/contracts`   | Framework-independent data and wire-format types                             |
| `packages/core`        | Stage graph, ports and pipeline contracts                                    |
| `packages/plugin-sdk`  | Extension points, configuration and lifecycle contracts                      |
| `packages/runtime`     | Explicit registration and composition boundaries                             |
| `packages/cli`         | The `tracemetis` executable                                                  |
| `plugins/template`     | Independently packaged, compile-checked authoring template                   |
| `plugins/trajectory`   | Claude Code, Codex, Cursor and WorkBuddy sources, actions and document facts |
| `plugins/local-store`  | Local file storage and revision-checked commits                              |
| `plugins/presentation` | Display text from names and three-turn node details                          |
| `plugins/web`          | Local web app, live tree viewer and offline page export                      |
| `viewer`               | Viewer requirements; implemented in `plugins/web`                            |
| `schemas`              | Plan for runtime validation of external data                                 |
| `evals`                | Separate model-quality and reader-task evaluation plan                       |
| `tests`                | Package boundaries, registry behavior and type contracts                     |
| `tooling`              | Package dependency rules shared by tests and lint                            |

Dependency direction:

```text
contracts ← core ← plugin-sdk ← runtime ← cli
               ↖───────────────┘
plugins → core + plugin-sdk
cli → trajectory + local-store + web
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
