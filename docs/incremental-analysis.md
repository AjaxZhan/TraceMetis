# Incremental goal analysis

`analyze-goals` accepts an explicitly supplied Claude Code or Codex JSONL file.
`GoalRun` owns reading, batch scheduling, durable checkpoints and publication;
`analyzeGoalBatch` owns user-turn decisions, the `ops` call, program checks and
fix rounds; `nameBatch` writes the box names and results. The workflow follows
[MIGRATION.md](MIGRATION.md) and the rules in `incremental/INCREMENTAL.md`,
`incremental/OPS.md` and `incremental/NAMES.md`.

## One batch

1. New user messages are decided first. The first one creates root `g1` (named
   by a short model call). Each later one either starts a new root or stays
   under an existing one.
2. The program writes `batch.md`: the tree so far, the new actions, labeled
   actions whose evidence changed, and pending actions. The labeler answers with
   one `ops` code block (JSON Lines: `add`, `set`, `label`, `change`, ...).
3. The program applies the ops and runs the label checks. Hard issues go back to
   the same conversation; the labeler answers with more ops. `--rounds N` allows
   `N - 1` fix rounds (default 2). Soft issues are only recorded.
4. A failed or empty answer is retried in a fresh conversation. Fix rounds are
   not retried.
5. The batch is committed even when issues remain. The issues are kept in
   `check.json` and shown to the next batch.
6. `nameBatch` names new or changed boxes in `display.json` and checks them
   (name width, result width, no trailing period or paths, numbers must appear
   in the tree, unique names under one parent), with one fix round. `--no_names`
   skips it.

## Input and completion

The reader captures a finite file boundary for each read and emits bounded event
chunks. Its cursor contains file identity, byte offset, decoder state and a SHA-256
hash of consumed bytes. Each continuation verifies that prefix before reading
appended bytes. Incomplete trailing JSON/UTF-8 remains unread. `TraceBatch.complete`
means the captured read boundary was reached; `pendingRecord` identifies an
incomplete trailing record. Neither means the agent finished.

The scheduler observes normalized events in order, including when the entire
file is already present. Thus complete replay and equivalent appends expose the
same evidence to the same batches. Model inputs contain only the observed prefix.
Natural batches contain 8–14 actions; a stable next action establishes a boundary.
The final action and short tail wait for more data. `--finish` flushes the tail,
requires final outcomes and resolves pending assignments. Finishing with an
incomplete trailing record fails without advancing over it. Empty input can
finish without a model call.

| Invocation              | EOF behavior                                                      |
| ----------------------- | ----------------------------------------------------------------- |
| No lifecycle flag       | Commit available stable batches and return with `finished: false` |
| `--watch [--poll_ms N]` | Poll for appended records; Ctrl-C returns 130 without finalizing  |
| `--finish`              | Process all available input and explicitly finalize               |
| `--resume`              | Continue the same run; combine with either behavior above         |

`--watch` and `--finish` are mutually exclusive. The producer/host decides when
the run has ended; a quiet interval or a model turn-ending record is insufficient.
Appending new observations after a finish reopens the run. An append that changes
an already assigned action, such as a delayed tool result, creates an evidence
update. A finalization without new actions creates a final-only batch. These may
have `from = to + 1`; `updatedActions` lists affected prior action numbers.

## Durable state and recovery

A run directory contains:

- `manifest.json` (`version: 3`, `workflow: "ops"`): immutable source, models, rounds, naming, service binding hashes and the hashes of `system.md` and `NAMES.md`.
- `system.md`, `NAMES.md`: the labeler's system prompt and the naming rules used by this run.
- `checkpoint.json`: source cursor/hash, buffered events, observed-event count, completion and committed batch records.
- `batch-NN-<id>/input.json`: exact events/actions supplied to this attempt and the source read cursor/hash.
- `batch-NN-<id>/batch.md`, `tree.md`: the labeler's view and the tree after the batch.
- `batch-NN-<id>/result.json`, `snapshot.json`, `labels.json`, `state.json`, `ops.json`, `diff.json`, `changes.json`, `check.json`: result, working labels, progress, applied ops, diff, changes and remaining issues.
- `batch-NN-<id>/display.json`, `names.meta.json`: box names/results and the naming check.
- `batch-NN-<id>/round-N.json` and model call files: ops, op errors, issues, raw output, usage and SDK session metadata.
- `batches.json`, `actions.jsonl`: published index and latest analyzed action prefix.

Source input is checkpointed before analysis. The observed count advances with
committed work so interrupted attempts can replay buffered events. A batch's
result files are written before atomically replacing the checkpoint. Only batch
directories named in that checkpoint are authoritative. Other attempts remain
available for inspection. Publication is refreshed from the checkpoint on resume,
including after interruption between commit and publication.

The source hash describes bytes consumed by the reader, potentially including
buffered events beyond the analyzed prefix. Each batch records its own observed
count and exact model input; the audit checks both. The final candidate's actions
file contains only its analyzed prefix, not buffered future actions.

`--resume` verifies source identity and consumed bytes plus the manifest and
saved batch structure. It restores stable goal IDs and previous snapshots rather
than asking the model to recreate them. It requires the same input path, backend,
model, service endpoint, standards and task materials. Key rotation is permitted.
A final batch left with issues is relabeled once per invocation; the revision
stays fixed. An interrupted/uncommitted attempt is retried, and its call records
are retained for usage inspection.

Only one writer may own a run directory. `.running` records its PID and start
time. Normal exit and signals release it. After an uncatchable crash, verify that
the owner has stopped before removing a stale `.running` file and resuming.

## Output and validation

Each committed batch publishes the full `.goals.json` snapshot and matching
`.check.json`, Markdown report and actions JSONL. `.goals.state.json` reports
`finished`, `accepted`, revision, observed/analyzed/buffered counts and pending
state. `accepted` means the latest candidate passed its checks; it is independent
of whether the producer has finished. Multiple output files are refreshed
individually; consumers needing a consistent recovery boundary use the checkpoint
and its immutable batch directory.

Issues left after the fix rounds do not block commitment. They remain
inspectable and are shown to the next batch; the final batch determines the exit
status (0 accepted/no batch, 1 issues left/error, 130 cancelled). Call and token
budgets cover labeling, user-turn decisions and naming.

`node tooling/audit-goal-run.mjs <session.goals.json>` validates consumed source
hashes, each batch's `batch.md` and labeler requests, the system prompt, the
label, progress, change and display files, and the published snapshot without a
model call. Tests cover complete-vs-append parity,
late evidence, short tails, partial records, finish-only updates, reopening,
interruption/restart, no-op reads, source mutation and CLI watching.

Agent conversation storage is separate from goal-run checkpoints. See the
[backend directory and resume configuration](../README.md#agent-backends-and-persistent-sessions).
