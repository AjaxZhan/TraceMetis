# Incremental goal analysis

`analyze-goals` accepts an explicitly supplied Claude Code, Codex, Cursor, WorkBuddy, Antigravity or Pi
JSONL file.
`GoalRun` owns reading, batch scheduling, durable checkpoints and publication;
`analyzeGoalBatch` owns user-turn decisions, the `ops` call, program checks, fix
rounds and consolidation; `nameBatch` writes the box names and results. The
models follow the rules in `packages/cli/standards/<language>/`: `GOAL_DEFINITION.md`,
`skills/trace-goal-labeling/REQUIREMENTS.md`, `incremental/INCREMENTAL.md` (with the
sections of `incremental/OPS.md` swapped in) and `incremental/NAMES.md`.

## One batch

1. New user messages are decided first, at low effort. The first one creates
   root `g1` (named by a short model call). Each later one either starts a new
   root or stays under an existing one.
2. The program writes `batch.md`. Its size stays about the same however long the
   run gets:
   - **Folded tree.** Goals advanced in the last 36 actions (`--compact-window`)
     and their ancestors are shown in full. Quiet subtrees under them take one
     line. Earlier roots that a later main root superseded, and that have been
     quiet for 60 actions, are archived to one line, together with their early
     user messages. Long evidence lists keep their first and last entries with
     the original numbers. `--compact-window 0` shows the whole tree instead.
   - **Working brief.** The labeler's own memo (`brief` op), digests of up to
     three governing documents and the last structured messages that scrolled
     out of view.
   - **Outlines.** A one-line outline of each document a new action wrote or read.
   - **Expiry.** Reasons are listed for the 18 actions before the shown context.
     Old uncertainty and precedence between hidden goals are left out. A pending
     action more than 24 actions old is marked as expired.

   The labeler answers with one `ops` code block at high effort (JSON Lines:
   `add`, `set`, `label`, `change`, `reopen`, `brief`, ...).

3. The program applies the ops and runs the label checks. Hard issues go back to
   the same conversation; the labeler answers with more ops. `--rounds N` allows
   `N - 1` fix rounds (default 2). Soft issues, the snapshot checks among them,
   are only recorded.
4. A failed, empty or timed-out answer (240 seconds) is retried in a fresh
   conversation. Fix rounds are not retried. A user-message decision that still
   fails takes its default (stay under an existing root; the first root gets a
   placeholder name), and a naming that still fails keeps the previous names.
5. A pending action at least 40 actions old, or any pending action in the last
   batch, keeps its current goal and is recorded in `reorg_state.auto_settled`.
6. Consolidation: a non-root subtree with at least 22 actions and 4 descendants
   that has gone quiet, and that shows structural debt (six or more flat
   children, a parent holding many direct actions, unbalanced compound children,
   or backed-up uncertainty), is reorganized in one tool-free call. The call gets
   the subtree, its actions and the related instructions, plans, messages and
   document excerpts inline. The program then flattens new single-child
   wrappers, repairs evidence and checks that nothing outside the subtree
   changed. A violation gets one fix round in the
   same conversation; otherwise the consolidation is rolled back. Large
   containers have a cooldown of 95 new actions (50 in the last batch).
   `--no-reorg` turns consolidation off.
7. The batch is committed even when issues remain. The issues are kept in
   `check.json` and shown to the next batch.
8. `nameBatch` names new or changed boxes in `display.json` and checks them
   (name width, result width, no trailing period or paths, numbers must appear
   in the tree or the progress, unique names under one parent). The first answer
   uses low effort and its one fix round medium effort. Above 22 goals, `tree.md`
   shows only the boxes to write with their ancestors, siblings and children.
   `--no-names` skips naming.

Effort is passed to Claude (Agent SDK and CLI) and to the Codex CLI. Other
backends keep their configured effort. Document facts come from the log alone:
writes and edits in Claude Code tool calls, Codex patches, heredocs, inline
Python writes and `cat`/`sed`/`head`/`tail` reads, never from the disk.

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
Natural batches contain 22–34 actions (`--batch-min`, `--batch-max`) and are cut
before a user message, an announcement or a plan update. An error-free waiting,
clock or quota probe counts as a quarter action, and a batch holds at most twice
the maximum. A stable next action establishes a boundary. Under `--watch` the
final action and short tail wait for more data. Finishing flushes the tail,
requires final outcomes and resolves pending assignments. Finishing with an
incomplete trailing record fails without advancing over it. Empty input can
finish without a model call.

| Invocation              | EOF behavior                                                     |
| ----------------------- | ---------------------------------------------------------------- |
| No lifecycle flag       | Treat the available input as complete and finalize it            |
| `--watch [--poll-ms N]` | Poll for appended records; Ctrl-C returns 130 without finalizing |
| `--finish`              | Process all available input and explicitly finalize              |
| `--resume`              | Continue the same run; combine with either behavior above        |

`--watch` and `--finish` are mutually exclusive. The producer/host decides when
the run has ended; a quiet interval or a model turn-ending record is insufficient.
Appending new observations after a finish reopens the run. An append that changes
an already assigned action, such as a delayed tool result, creates an evidence
update. A finalization without new actions creates a final-only batch. These may
have `from = to + 1`; `updatedActions` lists affected prior action numbers.

`tracemetis analyze` uses this to continue complete analyses. Its goal run reads
`inputs/session.jsonl`, a copy that grows in place (same inode, the read prefix unchanged)
with the whole lines appended to the original. After a `--finish` pass the copy is extended
again, and reading goes on while it grows. The presentation stage then reuses each node's
accepted card when the node's input is unchanged. Otherwise it moves the node's records to
`superseded/NNN/` and writes the card again. An analysis that writes only the cards asked
for (`details` in `analysis.manifest.json` lists their goal and constraint IDs; new analyses
ask for none unless the `details` setting is `all`) does this for those nodes alone; the
others keep their names and conclusions. `--resume --details-only --details <id>` writes that
node's card only and keeps the cards written before.

## Durable state and recovery

A run directory contains:

- `manifest.json` (`version: 6`, `workflow: "ops"`): immutable source, the agent and model of each stage (`agents`), rounds, batch limits, folding window, consolidation, naming, service binding hashes and the hashes of `system.md` and `NAMES.md`.
- `system.md`, `NAMES.md`: the labeler's system prompt and the naming rules used by this run.
- `checkpoint.json`: source cursor/hash, buffered events, observed-event count, the agent's working directory, completion and committed batch records.
- `batch-NN-<id>/input.json`: exact events/actions supplied to this attempt and the source read cursor/hash.
- `batch-NN-<id>/batch.md`, `tree.md`: the labeler's view and the tree after the batch.
- `batch-NN-<id>/result.json`, `snapshot.json`, `labels.json`, `state.json`, `ops.json`, `diff.json`, `changes.json`, `check.json`: result, working labels, progress, applied ops, diff, changes and remaining issues.
- `batch-NN-<id>/display.json`, `names.meta.json`: box names/results and the naming check.
- `batch-NN-<id>/round-N.json` and model call files: ops, op errors, issues, raw output, usage and SDK session metadata.
- `batch-NN-<id>/reorg-NN-<goal>-<mode>.json` and `.md`: each consolidation's outcome (including rolled-back ones) and its system prompt, prompt and answers.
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
than asking the model to recreate them. It requires the same input path, stage
agents and models, provider addresses, standards, task materials, batch limits, folding window
and consolidation setting. Key rotation is permitted. Runs started before
manifest version 6 cannot be resumed; start them again in a new directory.
A committed batch is never relabeled, the final one included. An
interrupted/uncommitted attempt is retried, and its call records are retained
for usage inspection.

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

Issues left after the fix rounds block neither commitment nor presentation.
They remain inspectable in `check.json`, are shown to the next batch and are
counted in the batch's progress line. The exit status is 0 when the run
completes, with or without issues left, 1 on an error and 130 when cancelled.
`tracemetis analyze` goes on to presentation once the tree is finished, whatever
issues its final batch kept. `checkGoals` reports broken references as errors,
which presentation and the page refuse, and gaps in the labeling (unassigned
actions, goals without supporting actions, missing evidence) as warnings, which
they show. Call and token
budgets cover labeling with user-turn decisions, each consolidation, and naming; their
limits come from `budgets.goals` in the user configuration and are not in the manifest.

`node tooling/audit-goal-run.mjs <session.goals.json>` validates consumed source
hashes, each batch's `batch.md` and labeler requests, the system prompt, the
label, progress, change and display files, and the published snapshot without a
model call. Tests cover complete-vs-append parity,
late evidence, short tails, partial records, finish-only updates, reopening,
interruption/restart, no-op reads, source mutation and CLI watching.

Agent conversation storage is separate from goal-run checkpoints. AnyAgent keeps each
stage's sessions and event journals under `~/.tracemetis/agents/`, or under `agents/` in
the directory given by `--state-dir`.
