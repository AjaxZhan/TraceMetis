# Incremental goal analysis

`analyze-goals` accepts an explicitly supplied Claude Code or Codex JSONL file.
`GoalRun` owns reading, batch scheduling, durable checkpoints and publication;
`analyzeGoalBatch` owns goal deltas, validation and bounded review/repair.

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

- `manifest.json`: immutable source, models, service binding hashes, materials and standards.
- `checkpoint.json`: source cursor/hash, buffered events, observed-event count, completion and committed batch records.
- `batch-NN-<id>/input.json`: exact events/actions supplied to this attempt and the source read cursor/hash.
- `batch-NN-<id>/result.json`, `snapshot.json`, `state.json`, `diff.json`, `changes.json`, `check.json`: candidate, progress/pending state, changes and verdict.
- `batch-NN-<id>/round-N.json` and model call files: candidates, checks, raw output, usage and SDK session metadata.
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
Increasing `--rounds` allows a rejected final candidate to use the remaining
rounds; the revision stays fixed and prior review rounds remain in the record.
An interrupted/uncommitted attempt does not consume the successful batch's repair
limit, though its call records are retained for usage inspection.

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

Structural failures block commitment. Semantic errors remain inspectable and
are carried to the next batch; the final candidate determines the exit status
(0 accepted/no batch, 1 rejected/error, 130 cancelled). The core shares call/token
budgets between labeler and reviewer. Each review has an independent context.

`node tooling/audit-goal-run.mjs <session.goals.json>` validates consumed source
hashes, committed prefix inputs, action assignments, review records and the
published snapshot without a model call. Tests cover complete-vs-append parity,
late evidence, short tails, partial records, finish-only updates, reopening,
interruption/restart, no-op reads, source mutation and CLI watching.

Agent conversation storage is separate from goal-run checkpoints. See the
[backend directory and resume configuration](../README.md#agent-backends-and-persistent-sessions).
