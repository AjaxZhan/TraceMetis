# Implementation roadmap

This document tracks the TypeScript scaffold. The original `PLAN.md` and Python
prototype are research history, not current implementation status.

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

- [ ] One source adapter preserving raw evidence references.
- [ ] One model adapter with cancellation, usage and budget enforcement.
- [ ] Action grouping, goal-tree stages and independent checks.
- [ ] Automatic title, summary and detail generation.
- [ ] Artifact storage, provenance and checkpoint recovery.
- [ ] One HTML exporter/viewer with evidence navigation.
- [ ] End-to-end CLI on held-out logs, without manual content editing.

## Extensibility validation

- [ ] Add a second source adapter without changing core interfaces unnecessarily.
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
