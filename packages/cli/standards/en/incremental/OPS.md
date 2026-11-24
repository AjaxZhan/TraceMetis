# Updating the Goal Tree with Operations

In `ops` mode (default), this file replaces the two same-named sections in `INCREMENTAL.md` (`Materials You Can See` and `Output`); all other sections apply as written.

## Materials You Can See

Everything is inline in this conversation — no file reads are needed:

- In the system prompt: `INCREMENTAL.md`, `GOAL_DEFINITION.md`, `REQUIREMENTS.md`, and any task briefs or workflow documents used during the run (paths starting with `materials/`).
- In the user message (`batch.md`): the user's words, the latest plan, and the live run-wide background brief; the current goal tree (recently active branches expanded in full, quiet subtrees and archived early roots folded to one-line summaries); recent action attributions and reasons; precedence links among currently visible goals; pending actions; several actions right before this batch with their attributions; and this batch's new actions.
- `"Outline"` and `"Intent"` under new actions: `"Outline"` is the structural outline of documents or code read or written by that action; `"Intent"` is a sentence excerpted from the agent's thinking right before the action showing what it planned to do. Intent is only a plan — when it differs from what the action actually did, judge by what the action actually did.

Earlier actions are known through the evidence, attribution reasons, and progress notes on the goal tree.

## Output

You do not rewrite files directly; write only the changes to make, and the program applies them to `labels.json`, `state.json`, and `changes.json`, keeping everything unmentioned intact. Field meanings match `REQUIREMENTS.md`; `state.json` progress goes in `progress`; each item of `changes.json` is a `change` operation; provisional status goes in `label`'s `pending`.

Output **only a single ```` ```ops ```` code block** — one JSON object per line, each an operation, with no other text. Operations execute in order.

**Action attribution**

```
{"op": "label", "action": 116, "goal": "g25", "why": "Reason"}
{"op": "label", "action": 117, "goal": "g25", "why": "Reason", "pending": "What evidence is being waited for"}
{"op": "label", "action": "88-91,96,102", "goal": "g25"}
```

- Every action in this batch must get a `label`. Reassigning earlier actions uses `label` too.
- `action` can be a single number or a range string like `"88-91,96"`. When reassigning an earlier action, `why` may be omitted to keep its existing reason.
- Every `label` is a fresh judgment: omitting `pending` settles it and clears any prior `pending`.
- Set `goal` to `null` when unattributable, stating why in `why`.

**Adding a goal or constraint**

```
{"op": "add", "id": "g28", "parent": "g1", "name": "Working name", "summary": "What this block achieved", "progress": "Where work stands", "evidence": [{"action": 124, "quote": "Exact substring"}]}
{"op": "add", "id": "c2", "constraint": true, "name": "Constraint text", "progress": "Where work stands", "evidence": [{"action": 30, "quote": "Exact substring"}]}
```

- Every new goal and constraint must include `progress`. Optional fields (`requires`, `incidents`, `skipped`, `status`, `side`, `unrealized`) follow `REQUIREMENTS.md` as needed. A constraint governing a single root goal may set `"parent": "<root_id>"`.
- Main-track root goals are created by the program when the user speaks; do not `add` main-track root goals with `parent: null` yourself (side goals outside the main track still use `"parent": null, "side": true`).
- Sibling ordering is handled automatically by the program from precedence links and start order.
- Number new IDs sequentially from the hint at the end of the user message; never use existing or deleted IDs.

**Updating an existing goal or constraint**

```
{"op": "set", "id": "g24", "summary": "What has been achieved so far", "progress": "Where work stands"}
{"op": "set", "id": "g7", "parent": "g11"}
{"op": "set", "id": "g8", "status": "failed"}
```

- `set` can update `name`, `summary`, `progress`, `parent`, `status`, `side`, `unrealized`, or replace an entire list field. Pass `null` to clear a field, such as `"status": null`; `"parent": null` places a goal at the root.
- Omit goals whose progress has not changed.

```
{"op": "push", "id": "g3", "requires": {"text": "Requirement", "evidence": [{"action": 59, "quote": "Exact substring"}]}}
{"op": "push", "id": "c1", "incidents": {"text": "One incident", "action": 122}, "evidence": [{"action": 121, "quote": "Exact substring"}]}
```

- `push` appends to `requires`, `incidents`, `skipped`, or `evidence` (an array appends each item).

```
{"op": "drop", "id": "g24", "requires": [3, 4]}
{"op": "move", "from": "g24", "to": "g25", "requires": [3, 4], "incidents": [1], "evidence": [5, 6]}
```

- Numbers refer to the 1-based item numbers shown on the goal tree at the start of this batch; earlier operations in the same block do not shift them.
- `move` transfers those items as-is to another goal or constraint without retyping them.
- If new actions in this batch advance a goal marked `[folded …]` again and you need its internal child goals expanded in the next batch, add `{"op": "reopen", "id": "g11"}`.

**Merging and deleting**

```
{"op": "merge", "from": "g9", "into": "g8"}
{"op": "delete", "id": "g21"}
```

- `merge` folds `from` into `into`: actions, child goals, requirements, incidents, and evidence on `from` move to `into`, references in `order` and `uncertain` update to `into`, and `from` is removed. Emit `set` separately if `into`'s name or summary should change.
- `delete` can only remove a goal that has no actions and no child goals left; move them first with `label`/`set`, or use `merge`.

**Precedence and uncertain points**

```
{"op": "order", "before": "g4", "after": "g27", "why": "Which kind of step-by-step relation"}
{"op": "unorder", "before": "g4", "after": "g27"}
{"op": "uncertain", "about": ["g24", "action 113"], "chosen": "Chosen reading", "alternative": "Other plausible reading", "why": "Reason for choosing"}
{"op": "resolve", "uncertain": [3, 7]}
```

- `resolve` removes settled uncertainty entries by the number after `u`.
- `order` connects only two sibling goals sharing the same `parent` (`after` uses `before`'s result, or `before` is a prerequisite stage/attempt of the same workflow that had to finish or be abandoned before `after` could begin — never add `order` for a mere chronological context switch between independent workstreams). When an early sibling A (already followed by B and C) merely received a late touch-up, link a new sibling D from the sibling whose result D uses or from the current tail of that workflow (`C → D`) rather than `A → D`, avoiding a false fork.

**Revisions to earlier results and run-wide context memo**

```
{"op": "change", "change": "What changed", "targets": ["g24", "g25"], "trigger": 118, "why": "Which new action prompted it and what it showed"}
{"op": "brief", "text": "Concise memo of overall stages & core definitions (<=500 chars; overwrite only when macro plan or core definitions change)"}
```

- `change` records one entry in `changes.json`. Omit it when merely labeling new actions and updating progress.
- `brief` preserves cross-batch macro context (overall stage breakdown, core design/module definitions, global constraints); omit it when macro context is unchanged.

If `batch.md` states that this is the final batch: the run has ended — write an outcome `summary` on every goal per `GOAL_DEFINITION.md` Section 6 (`set` its `summary`), and clear all pending flags.

After executing your operations, the program checks the result. Structural issues that break continuity (unlabeled actions, references to non-existent goals, parent-child cycles, goals with no advancing actions, or malformed operations) are sent back to you; reply with another ```` ```ops ```` block containing only the corrective operations without repeating operations that already succeeded.
