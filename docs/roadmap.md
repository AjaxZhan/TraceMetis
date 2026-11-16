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
4. **Ship the offline command and evaluate it.** Wire the services and HTML
   exporter into a proposed `tracemetis analyze <session.jsonl> --out <directory>`
   command. Generate the held-out session's page without manual edits. Have a
   reader answer the milestone questions and follow the evidence links. Record
   wrong or unsupported answers, elapsed time and model usage.

The [trajectory regression tests](../tests/trajectory.test.ts) exercise both
sources and compare grouping on the full [G5-C log](../examples/g5c/raw/session.jsonl)
with the [128 prototype actions](../examples/g5c/actions.json).

Once step 1 produces inspectable actions, work on steps 2 and 3 can overlap.
Try automatic summaries early against the [display guidance](../DISPLAY_TEXT.md),
especially for failed attempts and outcomes known only from an agent's report.
Use recorded model responses in CI and a budgeted real-model run for acceptance.
The goal-analysis command uses the same incremental path for complete files and
append-only logs. Recovery, stable goal IDs, late evidence and live watching have
fixture coverage; real-model acceptance remains a separate evaluation.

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
- [x] Goal-tree model stage, intent-aware reviewer, structural checks and bounded repair.
      The `analyze-goals` command runs incremental labeling, independent review and
      revisions on each action batch, with full prefix snapshots, change provenance
      and per-round audit records for both complete and growing logs.
- [x] Goal-run checkpoint recovery, append verification, live watching and explicit completion.
- [x] Claude, Codex, Pi and Cursor SDK session isolation under `~/.tracemetis`.
- [x] Display and detail stage plugins with AnyAgent conversations; per-node reader
      questions, fact cards and lossless layout in three turns. The
      `generate-presentation` command publishes the presentation and offline HTML.
- [x] Local artifact storage, action-stage provenance and trajectory checkpoint recovery.
- [ ] Presentation-stage checkpoint recovery.
      Per-job audit recovery is implemented (completed nodes reused, partial nodes
      restarted); integration with the general committed stage graph remains open.
- [ ] Debug inspection by run, session and revision, including an explicitly selected check's evidence.
- [x] Offline HTML exporter plugin with evidence navigation, rule-based expansion,
      action attribution, optional presentation input and `export-html` CLI.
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
- [ ] Offline batch replay: duplicate, late, partial and interrupted inputs.
- [ ] Runtime identity/reference checks and atomic view publication/readback.
- [ ] Local reanalysis and checkpoint concurrency tests.
- [ ] Test that appends during an update of one trajectory are processed together
      in the next update, using the cursor and goal snapshot committed by the first.
- [ ] Live source watching and revision-aware viewer updates.

## Multi-session analysis

- [ ] Session relation contract: resume, fork, child agents stored separately, and
      one task spread over several sessions. Observed links come from sources and
      inferred links from a collection stage, each with its basis and evidence.
- [ ] Discovery hints for grouping related sessions, such as project directory and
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

- [ ] On first launch, and only with the user's consent, scan the disk for agent
      trajectories in every supported format and list them. The user can pick which
      ones to display, or analyze all of them at once. Before a full analysis, warn
      that token usage may be large and show an estimate. The estimate is a formula
      over the size of the loaded data, such as its character count, and is shown
      for reference only.

## Skill edition

- [ ] The release script also produces a skill edition for users who prefer an agent
      skill to the CLI. It extracts the key prompts and scripts from the repository
      and processes them automatically, so the skill is generated, not maintained by
      hand.

Each feature is complete only when its behavioral contract and failure cases are
covered. Successful typechecking alone does not establish analysis correctness.
