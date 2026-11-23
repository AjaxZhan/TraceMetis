# Implementation roadmap

This document tracks the TypeScript scaffold. The original `PLAN.md` and Python
prototype are research history, not current implementation status.

## Next milestone

Generate an offline HTML goal tree from one explicitly supplied Claude Code or Codex
session with one CLI command. A reader should be able to identify the task, its
outcome and a failed or revised attempt, then open the log entry that supports
each answer. Use [G5-C](../examples/g5c/) for development. Before tuning prompts
or grouping rules, reserve a separate session containing a failure or change of
approach for acceptance.

1. **Read events and group actions.** Claude Code and Codex source plugins and
   deterministic action grouping are implemented. Behavioral tests exercise
   format decoding, scope, source references and replay.
   Every action must resolve to its raw records and stay within one session,
   agent and turn. Reading the full log and replaying it across an append must
   produce the same ordered event and action IDs. A partial final line becomes
   visible once completed.
2. **Commit and recover a single-session run.** Run the stage graph with
   explicitly supplied services. Local storage and trajectory recovery through
   separate CLI processes are implemented for both sources. Extend this to goal
   snapshots and presentations. Test with recorded outputs. Start from
   revision 1, interrupt an update and verify that the old view and cursor are
   intact. Retry and read revision 2 through `CommittedViewReader`. In a
   separate test, two writers starting at revision 1 must yield one commit.
3. **Generate and check the tree and text.** Use one model provider and separate
   stages for the goal snapshot and reader-facing text. Reject cycles, dangling
   references and mismatched presentation revisions. Bound repairs and model
   usage. With G5-C, review action attribution, outcome evidence and whether the
   titles and summaries convey what happened. Record warnings and repair attempts.
4. **Ship the offline command and evaluate it.** The command
   `tracemetis analyze <claude-code|codex> <session.jsonl> --out <directory>` now
   composes source/action processing, incremental ops labeling with program
   checks and fix rounds, per-batch naming, presentation and HTML export through
   AnyAgent. A real-model G5-C run with the earlier 8–14 action batches completes
   all 14 batches with no remaining issues; see
   [known issues](#known-issues-from-the-g5-c-ops-run). No real-model run of the
   long-trajectory workflow ([MIGRATION_ZOOM.md](MIGRATION_ZOOM.md)) has been made
   yet. Integration tests cover both source formats,
   recovery and cancellation, plus all 128 G5-C actions in 14 batches using a
   scripted SDK adapter. Generate the held-out session's page without manual edits. Have a
   reader answer the milestone questions and follow the evidence links. Record
   wrong or unsupported answers, elapsed time and model usage.

The [trajectory regression tests](../tests/trajectory.test.ts) exercise both
sources and compare grouping on the full [G5-C log](../examples/g5c/raw/session.jsonl)
with the [128 prototype actions](../examples/g5c/actions.json).

Once step 1 produces inspectable actions, work on steps 2 and 3 can overlap.
Check box names and results against [NAMES.md](../incremental/NAMES.md),
especially for failed attempts and outcomes known only from an agent's report.
Use recorded model responses in CI and a budgeted real-model run for acceptance.
The goal-analysis command uses the same incremental path for complete files and
append-only logs. Recovery, stable goal IDs, late evidence and live watching have
fixture coverage; real-model acceptance remains a separate evaluation.

## Known issues from the G5-C ops run

The first real-model run of the ops workflow (Claude, G5-C, 128 actions,
14 batches) finished with every batch accepted. It exposed these problems,
which are recorded here and not yet fixed:

- [ ] **Input token usage is not reported.** With Claude on user settings, almost
      every call reports `inputTokens=0` (output tokens look right). The
      input-token budget therefore has no effect, and cost figures in
      `check.json` and the presentation report undercount. Find out whether the
      SDK omits cached input or AnyAgent drops it, then fix accounting before
      any evaluation records usage.
- [ ] **Soft warnings accumulate.** Warnings grew from 4 in the first batch to
      26 in the last, mostly `[要求 6] … 引文在动作 N 里找不到` (a quoted
      passage is not found in the cited action). Determine whether the cause is
      the quote check, the action text shown in `batch.md`, or the model's
      quoting, and whether warnings are counted per batch or for the whole tree.
- [ ] **No parity check against the Python reference.** The TS checks
      (`validateLabels`, `checkNames`) are ports of `check_labels.py` and
      `names.py`. Run both on the same `labels.json` / `display.json` and
      compare the issues they report. The long-trajectory parts were compared
      during the port: on all 27 batches of the codex-notion zoom run, batching,
      the folded tree, the working brief, consolidation plans and packs, and the
      naming targets and tree match the Python output, and document facts match
      on the G5-C log. These comparisons are not yet automated.
- [ ] **Claude ignores the SDK system prompt on user settings.** The
      instructions are now inlined into the first prompt
      (`inlineInstructions`). Confirm whether this is an AnyAgent or SDK
      defect and remove the workaround once it is fixed upstream.

The Python workflow (`incremental/*.py`, `skills/trace-goal-labeling/scripts/`,
`panel/`, `integrations/echo_controller/`) stays in the repository as the
reference for these comparisons; see [MIGRATION.md](MIGRATION.md) and
[MIGRATION_ZOOM.md](MIGRATION_ZOOM.md). Its page features not yet in the web
viewer (user-message markers, goal ordering, laying tall children side by side)
are candidates once the held-out evaluation shows readers need them. The port
differs from the reference in one extraction rule: `bash_reads` skips every
token matching `^[s/].*/`, which also drops absolute paths and paths such as
`src/…`; the TS reader skips only sed scripts and addresses.

## Decisions and gaps from the long-trajectory port

Decisions made while porting [MIGRATION_ZOOM.md](MIGRATION_ZOOM.md):

- The specification is the zoom-brief branch's files listed in
  [MIGRATION.md](MIGRATION.md) plus MIGRATION_ZOOM.md; the Python reference and
  standards were copied verbatim.
- `bash_reads` skips only sed scripts and addresses (see above). On G5-C, 7
  actions gain reads and the run has 69 document snapshots instead of 63.
- Thinking effort reaches only Claude (SDK `effort` and CLI `--effort`), CodeBuddy
  (the `--effort` of each turn's session) and the Codex command
  (`model_reasoning_effort`). Codex, Pi and Cursor through AnyAgent ignore it; a
  configured effort has the same limit.
- Tests pin the earlier 8–14 batches with `--batch_min` / `--batch_max` so the
  multi-batch fixtures keep their shape; the default is 22–34.
- Goal runs and analyses with an older manifest version cannot be resumed; start
  a new output directory.
- Only providers are named. A provider is protocol, address and API key; the
  default and each stage choose an agent, a provider (optional), a model name and
  a thinking effort (optional). A model without a provider uses the agent's own
  login. Named model configurations were removed: a file's `models` section is
  still read, and agents that named one take over its fields.
- The four configurable stages are `label`, `organize`, `name` and `present`.
  Extracting actions from the log is mechanical and has no agent. User-turn
  decisions belong to `label`. Presentation is a stage, so `analyze` configures
  it like the others.
- Settings stay in `~/.tracemetis/config.json` rather than a new `settings.json`;
  the Settings page and `tracemetis config` edit the same file. Old fields
  (`labeler`, `label_model`, `service`, `label_service`, `services`) are migrated
  on read, and the next write saves the new form.
- A provider and its model are taken together from the first layer that sets
  either (stage flag, shared flag, saved stage, saved default), so
  `--model claude-opus-5.5` alone runs on the agent's own login. The agent and
  the effort are each layered on their own. `--services <file>` and `--service`
  were removed; providers come only from the configuration file.
- Resume compares each stage's agent, model, provider, effort and endpoint, not
  service names, so analyses started with model configurations still resume.
- A configured effort replaces every effort the pipeline would send for that
  stage; without it the pipeline's per-request efforts apply.
- Model names are free text. **Discover models** lists `GET /v1/models` (Anthropic
  or bearer authentication) only as a suggestion.
- Live trees mark only what the last batch changed: new boxes green, updated ones
  blue, with the highlight animation settling on that color. The per-box
  in-progress spinner was removed.

Gaps:

- [ ] No real-model run of the long-trajectory workflow: the cost and speed of
      high effort on labeling and consolidation, and whether 240 seconds per call
      is enough, are unverified.
- [ ] The Python live page (`run.py --follow` / `--render`) and
      `compare_zoom.py` were not ported; the web app replaces the first, and
      parity runs used ad-hoc scripts.
- [ ] Parity scripts are not in the repository or CI (see
      [No parity check](#known-issues-from-the-g5-c-ops-run)).
- [ ] The new Settings page, agent strip and change marks were checked by
      typecheck, build and tests only, not in a browser.
- [ ] Discovery of models was tested against a local server, not against real
      Anthropic, OpenAI or LiteLLM gateways.
- [ ] Progress is reported per step within a batch (grouping, organizing,
      naming), not per model token or per fix round.
- [ ] Remove `panel/`'s direct `@cursor/sdk` dependency. `panel/` is its own npm
      package outside the workspaces, and `run.mjs` calls the SDK directly, so a
      second copy is installed besides the one `@grok/agent-sdk` brings in.
      Retire `panel/` once `tracemetis.presentation-details` replaces it, or run
      its three turns through AnyAgent. `integrations/echo_controller/provider.py`
      runs `panel/run.mjs` and checks for `panel/node_modules/@cursor/sdk`, so it
      changes in the same step.

## Foundation

- [x] TypeScript/npm workspace package boundaries, discovered and checked from one
      rule file.
- [x] Draft data contracts and six capability interfaces.
- [x] Typed stage graph contracts: artifacts, stages, checks, repair and stage records.
- [x] Multi-session contracts: inputs from several sources, IDs unique across
      sessions, per-input cursors, and session- and collection-scoped stages.
- [x] Draft plugin metadata, configuration and lifecycle interfaces.
- [x] Plugin loading contracts: manifest dependencies, host configuration, leases
      and copy-on-write registry snapshots.
- [x] Explicit registry with duplicate/API-version checks.
- [x] Independent, compile-checked plugin authoring template.
- [x] CLI help/version and explicit failure for unavailable commands.
- [x] Formatting, lint, type checks, boundary tests and CI configuration.
- [ ] Runtime JSON validation and schema publication.
- [ ] Domain invariants and validation diagnostics.
- [ ] Plugin host: configuration loading, dependency binding, atomic load, leases
      and cleanup.
- [ ] Stage runner: plan validation, check scheduling, bounded repair and output reuse.

## First offline vertical slice

- [x] Claude Code and Codex source adapters preserving raw evidence references.
- [x] Claude/Codex CLI model clients with isolated contexts, cancellation, reported
      usage accounting, output checks and model-call budgets.
- [x] Deterministic action grouping.
- [x] In-memory intent extraction and action association for independent session checks.
- [x] Ops-based incremental labeling with program checks and bounded fix rounds
      ([MIGRATION.md](MIGRATION.md)). The `analyze-goals` command runs one ops call
      per batch, user-turn decisions and per-batch naming, with full prefix
      snapshots, change provenance and per-round audit records for both complete
      and growing logs. The independent reviewer was removed.
- [x] Long-trajectory labeling ([MIGRATION_ZOOM.md](MIGRATION_ZOOM.md)): 22–34
      action batches with quiet probes weighted, a folded tree and working brief
      of constant size, document outlines and snapshots rebuilt from the log,
      `reopen` and `brief` ops, pending expiry, single-call consolidation with
      program guards and rollback, neighborhood naming, per-call effort and a
      240-second call timeout.
- [x] Goal-run checkpoint recovery, append verification, live watching and explicit completion.
- [x] Independent Claude, Codex, Pi, Cursor and CodeBuddy SDK sessions with AnyAgent records under `~/.tracemetis`; user configuration/authentication inherited by default.
- [x] Display and detail stage plugins with AnyAgent conversations; per-node reader
      questions, a Markdown card and its layout in three turns over the node's material. The
      `generate-presentation` command publishes the presentation and offline HTML.
- [x] Local artifact storage, action-stage provenance and trajectory checkpoint recovery.
- [ ] Presentation-stage checkpoint recovery.
      Per-job audit recovery is implemented (completed nodes reused, partial nodes
      restarted); integration with the general committed stage graph remains open.
- [ ] Debug inspection by run, session and revision, including an explicitly selected check's evidence.
- [x] Offline page exporter (`tracemetis export`, `tracemetis.web-export` plugin) with
      evidence navigation, budgeted folding, action attribution, presentation details
      and timeline replay of every committed batch.
- [x] Complete offline `analyze` command with fixed input snapshots, bundled rules,
      model-service preflight, stage recovery and final artifact hashes.
- [ ] End-to-end CLI on held-out logs, without manual content editing.

## Extensibility validation

- [x] Add a second source adapter using the existing core interfaces.
- [ ] Add a second model provider and an independently packaged plugin.
- [ ] Multi-turn and child-agent fixtures with explicit causal links.
- [ ] English/Chinese presentation policies and evaluations.
- [ ] Establish a supported runtime/platform matrix and release/license policy.
- [ ] Verify packed-package installation before the first npm publication.

## Incremental operation

- [x] Draft stable node identity and reparent/removal rules; split/merge identity policy.
- [x] Bounded analysis calls with an explicit base revision and committed checkpoint result.
- [x] Full committed-view contract and a read-only port for revision-aware polling.
- [ ] Detailed split/merge lineage and optional revision patch contracts.
- [x] Offline batch replay: duplicate, late, partial and interrupted inputs
      (`GoalRun` fixtures for duplicate appends, late evidence, partial records
      and interruption).
- [ ] Runtime identity/reference checks and atomic view publication/readback.
- [ ] Local reanalysis and checkpoint concurrency tests.
- [ ] Test that appends during an update of one trajectory are processed together
      in the next update, using the cursor and goal snapshot committed by the first.
- [x] Live source watching (`analyze-goals --watch`, `analyze --watch`).
- [x] Live viewer updates: committed batches stream to the web app as frames, with
      effects for added, changed, moved and removed blocks.
- [ ] Viewer updates through `CommittedViewReader` once the general stage runner exists.

## Multi-session analysis

- [ ] Session relation contract: resume, fork, child agents stored separately, and
      one task spread over several sessions. Observed links come from sources and
      inferred links from a collection stage, each with its basis and evidence.
- [x] Discovery hints for grouping related sessions, such as project directory and
      parent session.
- [ ] Collection-level presentation and export: sessions as groups, with links
      between their goals.
- [ ] Aggregate view in the viewer.

## Hot reload

- [ ] Reload plugins in long-running hosts (watch mode, viewer, plugin development)
      when their configuration or code changes, rerunning only affected stages.
- [ ] Add the implementation's identity to the stage output reuse key, so changed
      code reruns even without a version bump.
- [ ] Bound memory across reloads, for example by running reloadable plugins in
      worker threads.
- [ ] Evaluate an existing plugin runtime, such as Cordis, for the host
      implementation.

## Trace discovery

- [x] On first launch, and only with the user's consent, scan the disk for agent
      trajectories in every supported format and list them. The user can pick which
      ones to display, or analyze all of them at once. Before a full analysis, warn
      that token usage may be large and show an estimate. The estimate is a formula
      over the size of the loaded data, such as its character count, and is shown
      for reference only. (`tracemetis serve`, Sessions page; `tracemetis sessions`.)

## Web service lists

- [ ] Paging on the Sessions and Analyses pages. Today `/api/sessions` and
      `/api/analyses` return every entry; Sessions draws the first 200 rows and adds
      200 more per "Show more" click, and Analyses draws every block. Page on the
      server, keep search, filters, directory groups and per-session analysis blocks
      whole across pages, and keep selections for batch analysis and deletion when
      the page changes.

## Skill edition

- [ ] The release script also produces a skill edition for users who prefer an agent
      skill to the CLI. It extracts the key prompts and scripts from the repository
      and processes them automatically, so the skill is generated, not maintained by
      hand.

Each feature is complete only when its behavioral contract and failure cases are
covered. Successful typechecking alone does not establish analysis correctness.
