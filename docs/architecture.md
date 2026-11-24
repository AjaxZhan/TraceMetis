# Architecture

Status: contracts are draft API version 1 and wire-format version 0.1. The generic
plugin host, pipeline runner and committed-view reader described below are contracts
without an implementation yet; the goal run, presentation, web app and export are
implemented. The CLI composes the trajectory sources and action grouping with
the local file store in the CLI work directory. The trajectory command can resume after restart.

## Design

TraceMetis is a modular monolith with explicit composition. TypeScript interfaces,
ordinary functions and npm packages provide the boundaries. A host loads the
plugins its configuration lists and binds each declared dependency explicitly.
There is no lookup by service name, no scanning of installed packages, and no
application-wide event bus. Reloading plugins in long-running hosts is designed
into the contracts and planned for implementation.

| Package                  | May depend on                                                              |
| ------------------------ | -------------------------------------------------------------------------- |
| `@tracemetis/contracts`  | No other workspace package or Node API                                     |
| `@tracemetis/core`       | `contracts`                                                                |
| `@tracemetis/plugin-sdk` | `core`                                                                     |
| `@tracemetis/runtime`    | `core`, `plugin-sdk`                                                       |
| `tracemetis` (CLI)       | `runtime`, the built-in plugin packages it composes, Node APIs             |
| `plugins/*`              | `core`, `plugin-sdk`, Node APIs, explicitly declared external dependencies |

The CLI composes `trajectory`, `local-store`, `model-cli`, `model-anyagent`,
`presentation` and `web`. The viewer is part of `plugins/web`; its browser code
(`src/app`) is bundled separately and cannot use Node APIs.

`tooling/boundaries.js` is the single source for this table. Workspaces are
discovered from the root `package.json`, so a new package is checked as soon as it
exists. The boundary tests fail when a workspace matches no rule, declares or
imports a package its rule does not allow, deep-imports another workspace, or has
project references that disagree with its dependencies. ESLint reads the same rules
for editor feedback. Add a dependency edge by editing the rule and this table.

## Data boundaries

1. `TraceEvent` preserves observations and stable source references. Session,
   agent, turn and tool-call identities are explicit. Missing fields stay missing.
   Recorded model reasoning is its own event kind, so a stage that must not see it
   can be given an artifact without it. One analysis may combine sessions from
   several sources, so session IDs are unique across sources and event IDs unique
   across sessions. Events carry no analysis run ID; the same session can belong
   to several analyses.
2. `Action` is a projection over events within one session, agent and turn. Its ID
   is the ID of its first event, so regrouping later events never renames earlier
   actions.
3. `GoalSnapshot` holds the goals, constraints, assignments, relations and
   uncertainties of one session. Goal and constraint IDs are unique across the
   sessions of an analysis. A goal is a main or side root, an attempt, or an iteration; it
   carries requirements, incidents, skipped steps and semantic versions whose
   provenance names the goal that produced them. Constraints have their own
   held/violated status. Execution parentage and semantic goal parentage are
   distinct relationships.
4. `Claim` records its basis (`observed`, `reported`, `inferred`) and evidence.
   Successful tool execution alone does not establish successful task completion.
5. `Presentation` is tied to a snapshot revision and locale. Each node has a title,
   a summary, one line per goal version and typed detail sections. Formatting and
   translation never change the source snapshot.
6. Exporters receive events, actions, snapshot and presentation together, grouped
   by session, so an export can link every claim back to the raw evidence.
   `SessionView` defines this shared shape in `contracts`; `SessionExport` remains
   its exporter-facing alias. `CommittedView` carries all sessions resolved from
   one checkpoint, with its run ID and revision. Locale remains in each presentation.
7. `RunManifest` and `Checkpoint` are durable data, independent of plugin objects.
   A manifest lists every input with the source plugin that reads it. A checkpoint
   binds artifact keys, per session where applicable, to stored content, records
   how each stage produced its output, and keeps one read position per input.

Three independent versions are required: wire `schemaVersion`, analysis
`revision`, and a goal's semantic `versions`. npm package versions and plugin API
versions are separate compatibility concerns.

Types are compile-time contracts only. They do not validate JSON, enforce deep
immutability, verify evidence, or establish graph correctness. Runtime schema
validation and domain checks are future work, tracked in the roadmap.

## Stage graph

Analysis is a graph of named stages exchanging named artifacts. A stage declares
the keys it reads and the one key it writes, and receives only those inputs.
Plugins add keys through module augmentation. Artifacts have one of two scopes:

- **Session** artifacts (`SessionArtifactTypes`) have one value per session. A
  `SessionStage` runs once per session and sees only that session's values. Each
  session's output is reused until that session's inputs change, so adding a
  session to an analysis never reruns the others.
- **Collection** artifacts (`CollectionArtifactTypes`) have one value for all
  sessions of an analysis, such as relations between sessions. A
  `CollectionStage` runs once and receives each session artifact it reads as a map
  keyed by session ID.

A session stage cannot read collection artifacts; that keeps sessions independent.
The first slice is expected to look like this, once per session:

```text
sources → trace.events → [group actions] → trace.actions
          (by session)                        ↓
                              [build goal tree] → analysis.snapshot
                                             ↓
                     [write presentation] → analysis.presentation
                                             ↓
     exporter(sessions: events, actions, snapshot, presentation)
store: immutable artifacts and revision-checked checkpoints
```

Each bracketed step can be split further, for example into separate goal, attempt
and assignment stages, without changing the stages around it. A stage is either
`deterministic` (a pure function of its inputs) or `model`. A model stage uses the
provider supplied to its factory.

A `SessionCheck` or `CollectionCheck` reviews one target artifact after its stage
runs. It may read
artifacts the producing stage cannot see, such as raw events for a stage that only
sees actions. That keeps a reviewer independent of the work it reviews. A check
reports `ValidationIssue`s with a subject and a reference to the rule it enforces.

The whole-session goal labeler consumes actions. In the incremental CLI, each batch labeler reads `batch.md` and answers with ops; the program applies them and runs the label checks, and hard issues go back to the same conversation for bounded fix rounds. A session check created with
`createActionIntentCheck` receives the same actions plus excerpts of recorded
reasoning associated with individual action events. It derives the excerpts in
memory from the full session on each invocation. The check version includes the
extraction rule version. Excerpts are local to the check callback. A check that
requests repair should describe the observable problem and cite the action
evidence so the labeler can revise its output using its own inputs.

The planned runner receives `PipelineDependencies` explicitly and must enforce:

- Every artifact key has exactly one producer and one scope; `trace.events` comes
  from the sources, partitioned by `TraceEvent.sessionId`.
- The stage graph is acyclic and every declared read is available.
- A session stage runs, is checked, repaired and recorded separately for each
  session.
- A stage sees only its declared reads.
- Checks run after their target is produced; errors reject the output, warnings are
  recorded in the stage's attempt.
- A rejected output is repaired only by a stage that implements `repair`, at most
  `RunBudget.maxRepairRounds` times. Repair stops early when the error count stops
  falling. Every attempt is kept in the `StageRecord`.
- An output that still has errors cannot be committed, nor can anything downstream.

Critical work is awaited directly; a progress notification is never a substitute
for a durable commit. The runner must also enforce these invariants:

- `AnalysisRequest.baseRevision` must match the current committed revision; null
  means create only. A new commit has revision `(baseRevision ?? 0) + 1`, supplied
  to stages as `StageContext.revision`.
- Reader cursors advance only with the checkpoint for successfully processed data.
- Checkpoint writes reject stale expected revisions; retries cannot overwrite
  newer state or duplicate externally visible effects.
- Budget limits, model usage, repair attempts and cancellation are explicit.
- Model calls, algorithms and prompts are versioned in run provenance.
- Interrupted work resumes from validated artifacts and checkpoints.

None of these runner behaviors is implemented by the current registry.

## Plugin boundary

A plugin provides one capability: source, model, stage, check, exporter, or store.
Each plugin module's default export is a typed `PluginDefinition` with a manifest,
a configuration parser and a factory. The manifest declares the services the
plugin needs, by name and kind, and the factory receives exactly those as
arguments.

A host loads plugins from a configuration (`HostConfig`). Each entry names a
module, its configuration and, where several plugins of a kind are loaded, the
plugin ID bound to each dependency. Only listed modules are imported. The host
imports them through a `ModuleImporter` it supplies, which keeps the runtime free
of Node APIs; only host workspaces may import a module whose specifier is computed
at runtime.

`PluginHost` defines loading and reloading. It is a contract only:

- `load()` is atomic. A failure disposes everything that call created, and the
  previous plugins stay active.
- Plugins are created after their dependencies; cycles are rejected.
- A run holds one `ServiceLease` from start to end, so a reload affects only later
  runs. Registries are copy-on-write, which makes a lease a cheap snapshot. A
  replaced instance is disposed once no lease includes it.
- Every `load()` imports modules again, so it also picks up changed plugin code.

The registry stores already-created services; it neither constructs them nor
takes ownership of their resources.

Hot reload has two constraints its implementation must handle. Output reuse is
keyed by stage version, configuration and inputs, so a stage whose code changed
without a version bump would serve stale output; the reuse key must also identify
the implementation, for example by a content hash of the plugin module. And Node
cannot unload an ES module: a re-imported module is a new copy and the old one
stays in memory, so a host that reloads often should run reloadable plugins in
worker threads it can terminate.

`PluginContext.signal` belongs to the plugin's lifetime. `RunContext.signal`
belongs to one analysis run. Plugins propagate cancellation to their I/O and must
not retain invocation-specific state in shared global variables.

On shutdown, the host will stop admitting work, cancel or drain active runs,
persist recoverable state, unregister services, and await their disposal. Startup
failure must also dispose any instances already created. Dependency-aware host
cleanup is a planned runtime feature, not a property of the current registry.

Plugins are trusted code in the host process. Namespace separation is not a
security sandbox. A future untrusted-plugin execution model needs a separate
process boundary and a deliberate protocol.

## Trace discovery

A source that can enumerate its inputs implements `TraceSource.discover()`. Only
the source knows where its format is stored and how to recognize it, so the host
asks each registered source for a listing and merges the results. The host calls
`discover()` only after the user consents and passes the directories the user
allowed; without them, a source checks only its format's default locations.
Discovery reads only what the listing needs and runs outside any analysis run, so
it receives cancellation but no run ID or budget. Each listed trace carries the
`SourceRef` that `read()` accepts.

## Incremental processing

Stages exchange typed values in memory. The trajectory command stores immutable
event and action arrays as content-addressed files in the work directory by
default. It writes the artifact bindings, grouping records and input cursor
to a single `checkpoint.json` in a temporary directory beside the intended
revision. After flushing the file, it atomically renames the directory to the
revision number. Readers open the highest published revision. A competing
rename to the same nonempty directory fails. Content hashes verify the stored
bytes. The general analysis runner will include downstream artifacts. The CLI
publishes named project artifacts from committed revisions. Programmatic callers
may omit the store for an in-memory read. The planned debug export can show one
check's action ID, matched event ID, reasoning source and selected text for a
given run, session, revision and check version. Failed attempts can be inspected
separately from the last successful checkpoint.

On restart, restore the committed event prefix before reading from its cursor.
The last old event may contain reasoning whose corresponding call is in the
new batch. Rebuild the associations against the merged events and current
action groups. Cached stage outputs and cached check verdicts have distinct
dependencies. Reusing a verdict requires the same target content, check set,
versions, configuration and declared input digests. New writers should record
every completed check in `StageAttempt.checks`, including successful checks
with zero issues. For older attempts with no check records, rerun the checks.

Each `AnalysisPipeline.run()` call processes one bounded update of the same
analysis, identified by `RunContext.runId`. `AnalysisRequest.baseRevision` names
the checkpoint it builds on. For successive updates of one trajectory, the host
waits for the active update to commit before starting the next one. Log appends
that arrive during analysis accumulate for the next read. That update resumes
from the committed cursor and uses the matching goal snapshot to relate new
actions to existing nodes. If an update fails, a retry starts from the last
successful checkpoint. Independent trajectories can be analyzed in parallel.

Source readers capture a finite input boundary, emit batches with opaque
cursors, and finish with
`TraceBatch.complete: true`. That flag means the read ended, not that the agent's
task ended. Partial trailing records remain unread until a later invocation.

The runner combines newly read events with committed events, deduplicating by
event ID. Stages receive the full current inputs and their own previous output
from the base checkpoint through `StageRequest.previous`; session stages receive
only that session's previous output. New sessions and artifacts have no previous
output. A stage can use it for local reanalysis, but the contract does not supply
an incremental algorithm. A `StageRecord` allows reuse when stage identity,
configuration and inputs are unchanged. Locale must participate in the reuse key
for presentation stages, since it is supplied through context.

The CLI goal analyzer implements the incremental algorithm through `GoalRun` and
`analyzeGoalBatch`: bounded source reads, ordered event observation, 22–34 action
batches, a folded tree view and working brief of constant size, single-call
consolidation of quiet subtrees, late-evidence updates and explicit finalization.
Document facts (files, outlines and snapshots) are rebuilt from the log by the
trajectory plugin and passed to the core as data. Its durable checkpoint
selects immutable batch outputs and preserves pending state across appends.
See [incremental analysis](incremental-analysis.md) for the run layout and lifecycle.

Node identity and revision rules:

- Goal and constraint IDs stay stable when their content, status or parent/scope
  changes. IDs cannot depend on mutable names, tree paths or array positions.
  Retired IDs are not reused within an analysis.
- `Goal.parentId` is the sole source of tree parentage; children are derived.
  A continuing goal can acquire children without changing its ID. A true split
  or merge retires the original nodes and allocates fresh IDs for the replacements.
  Detailed split/merge lineage is deferred.
- Each `GoalSnapshot` is a full replacement, permitting additions, edits,
  reparenting, removals and action reassignment. Removing a node must also repair
  every current reference to it, including children, assignments, constraints,
  relations, uncertainties, version provenance and presentation targets. Parentage
  must remain acyclic and all references valid. A failed attempt remains a node
  with a failed status; it is not removed merely because it failed.
- Raw observations and earlier snapshots remain intact. An analysis correction
  advances the checkpoint revision; it does not by itself add a semantic
  `GoalVersion`, which records changes in the agent's task understanding.

The runner validates the full next state and stores its immutable artifacts before
atomically committing checkpoint bindings and source cursors. `AnalysisResult`
includes the committed checkpoint. Stale bases are rejected, and cancellation or
failure before commit leaves the previous view intact. If nothing changed,
including reader cursors, the runner may return the existing checkpoint and
results without a new revision.

`CommittedViewReader` is a read-only host service composed over the store, not a
new plugin capability. It resolves a complete `CommittedView` from one checkpoint;
missing or inconsistent artifacts are errors, never a partially published view.
`ViewRequest.afterRevision` supports polling: return null if no checkpoint exists
or no newer revision is available. Reading does not trigger analysis or model calls.
Store reads accept `OperationContext`, so resolving a view needs only cancellation,
not an analysis invocation or model budget.
The viewer imports the request and data types from `contracts`, not this core port.

The view's revision is the checkpoint revision. A reused session snapshot may
retain an older revision, but its presentation must still reference exactly that
snapshot revision. All data belongs to the envelope's run, session IDs agree
within each session, and the runner ensures presentations use the requested locale.
Even when only one session changes, the view includes every session. Clients can skip
intermediate revisions because each view is complete; no patch chain is required.
The [viewer](#viewer) states its rules for these views.

These are contracts only. Implement and validate offline batch replay first:
duplicates, late tool results, incomplete lines, user amendments, cancellation and
late child-agent logs. Revision readers over the committed store, domain checks,
local reanalysis and patch protocols are not implemented. Live
watching is implemented by the goal run (`analyze --watch`), and the web service
reads its committed batch records directly as timeline frames; see
[the web plugin](../plugins/web/README.md).

Development compatibility: callers must now supply `AnalysisRequest.baseRevision`,
stage runners must supply `StageContext.revision`, and pipeline results must include
`checkpoint`. Read-only store methods now accept `OperationContext` without a run
budget. Existing snapshot wire fields and the `SessionExport` shape are
unchanged; the view envelope is additive. The unpublished contracts remain draft
wire version 0.1 and plugin API version 1.

## Viewer

The viewer is implemented in [`plugins/web`](../plugins/web/README.md). One browser
bundle runs in the local web app, in the temporary viewer of `analyze`, and inside
exported pages, which embed it with validated session data and every timeline frame.
The live app receives committed batches as delta-encoded frames over server-sent
events instead of polling `CommittedViewReader`; the rules below still apply to it.

The viewer consumes `CommittedView` from `@tracemetis/contracts`: a complete view
of one analysis checkpoint, containing each session's events, actions, accepted
snapshot and presentation as `SessionView`. Exporters share that session shape.
The viewer must not import core or runtime, call model providers, infer goal
structure, or mutate accepted snapshots. Evidence navigation resolves the
references carried by the input data.

- Start with `ViewRequest` for a run; subsequent requests can include
  `afterRevision`. Transport and polling timing are host choices; the browser only
  depends on the wire types.
- Accept views only for the requested run. Within that run, ignore duplicate or
  older envelope revisions, including out-of-order responses. Reset the revision
  baseline when switching runs. Missing intermediate revisions require no replay.
- Verify run/session identity, supported schema and snapshot/presentation
  consistency before replacing all accepted data together. A reused session's
  snapshot revision may be older than the envelope; its presentation must match
  that snapshot exactly. Reject invalid updates and keep the last valid view.
- Derive children from `parentId`. New nodes appear, existing IDs can change
  content or parent, and absent nodes/sessions are removed. Recompute affected
  indexes, aggregate counts, layouts and details, including the selected node's
  details when its ID is unchanged. Do not cache details by ID alone.
- Selection, expansion, scroll anchors and layout positions belong to local UI
  state, keyed by run/session/node identity. Preserve them for surviving nodes
  across edits and reparenting. Clear selection and details when its node is
  removed, and discard state for removed nodes/sessions. Never apply an old
  node's interaction state to a fresh ID created by a split or merge.
- Animate additions, updates, moves and removals after accepting the consistent
  next state. A full data replacement need not recreate the DOM or reset the
  viewport.

The viewer renders text through DOM text nodes only, folds large trees to a block
budget and supports keyboard navigation. Its interface text is English; the analysis
content is in the analysis language.

## Why this scope

The architecture adopts explicit dependencies, replaceable capabilities and owned
lifetimes. It leaves pure algorithms as ordinary code. Loading and reloading are
defined as runtime contracts first. An existing plugin runtime, such as Cordis,
can be evaluated for the host implementation once long-running hosts exist,
without changing the contracts or the core.
