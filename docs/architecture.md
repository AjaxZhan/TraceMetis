# Architecture

Status: development scaffold. Contracts are draft API version 1 and wire-format
version 0.1. Only registration and the CLI help/version entry point execute today.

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
| `tracemetis` (CLI)       | `runtime`, Node APIs                                                       |
| `plugins/*`              | `core`, `plugin-sdk`, Node APIs, explicitly declared external dependencies |
| Future viewer            | `contracts` and frontend dependencies                                      |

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

- A run's base revision must match the current committed revision.
- Reader cursors advance only with the checkpoint for successfully processed data.
- Checkpoint writes reject stale expected revisions; retries cannot overwrite
  newer state or duplicate externally visible effects.
- Budget limits, model usage, repair attempts and cancellation are explicit.
- Model calls, algorithms and prompts are versioned in run provenance.
- Interrupted work resumes from validated artifacts and checkpoints.

None of these runner behaviors is implemented by the scaffold's registry.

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

`TraceSource.read()` can emit batches with opaque cursors. `StageRequest.previous`
gives a stage its output from the previous revision. A `StageRecord` stores the
stage version, configuration hash and input digests, so a runner can reuse an
output whose inputs did not change. Stable action IDs keep earlier assignments
valid when new events arrive. These contracts reserve the boundary; they do not
provide an incremental algorithm or a watcher implementation.

Design and validate offline replay first: duplicates, late tool results, incomplete
lines, user amendments, cancellation and late child-agent logs. Split/merge
lineage and patch operations require a separate contract before implementation.

## Why this scope

The architecture adopts explicit dependencies, replaceable capabilities and owned
lifetimes. It leaves pure algorithms as ordinary code. Loading and reloading are
defined as runtime contracts first. An existing plugin runtime, such as Cordis,
can be evaluated for the host implementation once long-running hosts exist,
without changing the contracts or the core.
