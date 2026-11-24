# Goal Labeling: Incremental Batches

`REQUIREMENTS.md` describes labeling a completed run all at once. Here the situation is different: the run is still in progress, actions arrive in batches, and you are responsible for one batch. This file supplements and overrides the parts of `REQUIREMENTS.md` affected by incremental batching; follow `REQUIREMENTS.md` and `GOAL_DEFINITION.md` for everything else.

## Your Situation

- The run has not ended yet and more actions will follow (`batch.md` states at the top whether this is the final batch).
- Earlier batches were handled by other labelers — each batch is a fresh person. You cannot see their reasoning, only the results they left behind: `labels.json` (the goal tree and each action's attribution) and `state.json` (each goal's progress).
- After you finish, the next batch's labeler will likewise see only those two files you leave behind. Whatever they will need to know must be written into them.

## Materials You Can See

- `batch.md`: the user's words, the latest plan, the live run-wide background brief (summarizing observed top-level stages, key domain terms, and governing spec digests), the current goal tree (recently active branches expanded in full; quiet subtrees and archived early roots folded into one-line summaries), pending actions not yet settled, several actions right before this batch with their attributions, and this batch's new actions.
- `labels.json`, `state.json`: the results left by the previous batch, which you update.
- `"Outline"` and `"Intent"` under new actions: `"Outline"` is the structural outline of documents or code read or written by that action; `"Intent"` is a sentence excerpted from the agent's thinking right before the action showing what it planned to do. Intent is only a plan — when it differs from what the action actually did, judge by what the action actually did.
- `materials/`: task briefs and workflow documents used during the run (if any).

Earlier actions are understood through the summaries, progress notes, evidence, and action spans on the goal tree.

## What to Do

1. **Attribute every action in this batch**, following `REQUIREMENTS.md` Requirements 8 and 9. You may attribute an action to any goal on the tree regardless of how long ago it was last advanced: the agent often pauses halfway, works on something else, and comes back much later. Goals marked `[folded …]` or `[archived …]` have their internal child goals collapsed — leave their internal structure untouched during unrelated work; if new actions advance a folded goal again, attribute the actions to it first (and emit `reopen` if you need to subdivide its internal child goals), and it will expand automatically in the next batch.
2. **When new actions bring new evidence, promptly adjust earlier structure or attributions.** Judge everything by readability and clarity for the reader: if adjusting the structure makes the goal tree clearer, adjust it right away — do not hold back out of concern over making many changes. For example:
   - Several existing goals turn out to be steps of one larger goal → create their parent goal above them;
   - Two goals turn out to be repetitions of the same approach → reorganize them as loop iterations;
   - The agent switched approaches → mark the earlier one failed and place both under the shared goal;
   - What looked like one goal turns out to be two, or what looked like two turns out to be one;
   - An earlier action was misattributed, or a pending action can now be settled.
   There is no limit on the scope of revisions, but every revision to earlier work must be recorded in `changes.json` stating which new action prompted the change. Without new evidence, do not alter earlier judgments.
   Earlier batches, lacking full evidence, often place several goals flat at the same level. When later actions show that they are steps of one shared goal or repeated passes of the same approach, creating the parent goal above them and moving them into it completes the earlier judgment from new evidence rather than overturning it — you must do this.
3. **Check structure before outputting operations.** For every goal created or advanced in this batch, compare it against its existing siblings under the same parent:
   - Together with which siblings does it form one larger goal?
   - Is it repeating the same approach a sibling already carried out?
   - Is it switching to a different approach to replace a sibling?
   - Does it use the output or decision of an existing sibling (including `[folded …]` or `[quiet …]` siblings), or follow as the next gated stage of the same sequential workflow? Check the sibling precedence links: record `order` from the sibling whose result it uses (or from the current tail of that sequential workflow), leave mutually independent workstreams unlinked rather than chaining mere context switches, and never attach a new goal after an early sibling solely because that early sibling just received a late touch-up, creating a false fork.
   If any of these holds, adjust per Step 2 or the precedence rules. If you are still unsure, record the alternative structure in `uncertain`.
4. **Update `state.json`**: a one-sentence progress note for each goal.
5. **Maintain the run-wide context memo (`brief`) as needed**: only when actions in this batch establish or update the overall stage breakdown of the task, core design/module definitions, or cross-stage global constraints, emit a `brief` operation (at most 500 characters) to preserve this concise memo for later batches after early actions scroll out of the window; omit `brief` when the macro picture has not changed. Note: the memo is only for understanding where already-observed actions fit — do not pre-create goals for steps that have no actions yet.

## Do Not Predict

Do not create goals that no action advances yet, and do not mark failure ahead of time. Steps written in a plan that the agent has not started doing yet do not get goals either.

When you cannot tell yet whether something is a loop, an attempt, or part of a larger goal, build what you can see now and write the alternative structure into `uncertain` for later batches. As soon as evidence appears, adjust per Step 2 under "What to Do."

## Pending Actions

Some actions in this batch cannot yet be assigned with confidence from what is visible so far (for example, when you need to see what the agent says next). You may mark them provisional: fill in `goal` (the most likely one right now) and `why` as usual, plus `"pending": "what evidence is being waited for"`. The next batch's labeler will see it and settle it (clearing `pending`) once evidence arrives. Provisional labels are only for evidence expected in the immediately following batches; any pending action marked expired must be settled in the current batch from existing information (re-emit a `label` without `pending`) rather than left hanging indefinitely. Never leave an action unlabeled just because it is pending.

## Goal IDs

- Keep a goal's ID unchanged no matter how it is moved or renamed. A reader watching the live tree sees a changed ID as a different block. When creating a parent goal above existing goals and moving them under it, keep the existing goals' IDs unchanged.
- When merging two goals, keep the ID that appeared first. When splitting a goal, keep the original ID on the primary piece.
- Use fresh IDs for new goals; never reuse a deleted ID.

## Goal Progress

- You do not need to decide whether a goal is permanently finished; any goal may still receive later actions.
- `summary` states what this block has accomplished so far; update it when later actions advance it.
- Each goal's `progress` in `state.json` states in one sentence where work stands — if the agent is waiting on something and will resume afterward, include that too (for example, `"Submitted the full regression suite; waiting on test cluster results before fixing failing cases"`).
- Record incidents and failure markers strictly from what has already occurred.

## Output

Update the working files and verify valid JSON:

- `labels.json`: same format as `REQUIREMENTS.md`, covering every action up to the last action of this batch. Entries in `labels` may include `pending`; omit `responses`.
- `state.json`: one entry per goal and constraint.

```json
{"g12": {"progress": "Adding unit tests for export"},
 "g9": {"progress": "Configuration file updated"}}
```

- `changes.json`: revisions made in this batch to earlier batches' results (omit routine new action labels and `state.json` updates).

```json
[{"change": "Placed g6 and g7 under newly created g11 (Migrate export to new interface)", "targets": ["g11", "g6", "g7"], "trigger": 40, "why": "In action 40 the agent stated that updating both the data format and callers serves migrating export to the new interface"}]
```

  Write `[]` when there are no structural revisions to earlier work.

If `batch.md` states that this is the final batch: the run has ended — write an outcome `summary` for every goal per `GOAL_DEFINITION.md` Section 6, and clear all `pending` flags.
