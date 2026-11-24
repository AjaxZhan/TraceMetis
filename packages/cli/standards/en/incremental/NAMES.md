# Box Titles and Conclusions: Incremental Naming

While the run is still growing batch by batch, do this step separately after each labeled batch: write the short box name and one-line conclusion shown on every newly added or changed goal. The reader is the reader in `GOAL_DEFINITION.md` Section 6, who is watching this tree grow.

## What You See

`tree.md`: the entire current tree. One block per goal showing its ID, current box name and conclusion (`—` if none yet), working name, direct action count, and one-line summary. Targets you must write are marked:

- `[NEEDS NAME: ...]`: newly created, working name changed, or moved to a new parent.
- `[NEEDS CONCLUSION: ...]`: newly created, summary changed, or status changed (for constraints: new evidence or incidents). These goals show their full summary, and constraints show their evidence and incidents.

## What to Do

- Write every marked item — do not miss a single one.
- Leave unmarked box names untouched. The reader is watching this tree live; changing an existing name forces them to re-orient. Rename an existing box via `also` only when this batch's changes made that name wrong or ambiguous (for example, it now collides with a new sibling, or its parent now says the same thing), and state `why`.
- Do not alter the tree: do not change parent-child links, and do not add or delete goals.

## How to Write Box Names

The reader tells at a glance what a block does from its box name.

- **Verb + object**, naming what this block does: **2–4 words, at most 24 characters**, no trailing period.
- **Do not repeat what the parent block already says.** Seeing a child inside its parent, the reader already knows that context — write only what distinguishes this child from its siblings.
- **Loop iterations write only `"Round k"`** (strictly for passes under a loop parent that repeat the same approach; sequential stages, distinct work modules, or chronological continuations must name the actual work done, never `"Round k"`).
- **For attempts, name how the approach differs**, not the outcome.
- **Use parallel phrasing across siblings** at the same level (for example, all starting with a verb).
- Omit modifiers, outcomes, file paths/names, and numbers. Use the reader's words, not internal names, file names, or opaque abbreviations from the action stream.
- **Use concrete, observable verbs** — such as `Read`, `Check`, `Write`, `Edit`, `Test`, `Summarize` — not vague verbs like `Clarify`, `Determine`, `Advance`, `Handle`, or `Process` that do not say what was actually done.
- The working name is only for the labeler — do not copy it; write fresh per this section.
- Constraints also get names stating the condition to uphold, such as `"Keep budget under cap"`.

## How to Write Conclusions

The reader learns how a block has turned out so far from its conclusion.

- **State a fact, not a full sentence.** At most 36 characters (at most 48 characters for constraints), with no trailing period and no file paths or file names.
- **Pick the single point the reader cares about most**, in this order:
  1. When unachieved or failed: why it fell short or by how much;
  2. When there is a key number: state the number (such as score, count, or pass rate);
  3. Otherwise: the main finding or change achieved.
- When a block is still in progress, write the sharpest fact established so far; if there is no concrete fact to report yet, write the empty string `""`.
- **Do not narrate routine process.** `"Read files"`, `"Updated draft"`, or `"Logged notes"` applies to every block and tells them apart from nothing.
- **State the same kind of fact across siblings** at the same level so the reader can compare across them (for example, every loop round states that round's score or main bottleneck).
- Do not repeat the box name. Incidents have their own badge — keep them out of conclusions.
- Numbers may come only from summaries and evidence on the tree — never invent numbers.
- A root goal's conclusion states the overall result of that top-level goal so far. A constraint's conclusion states whether it held.
- Use plain reader terms in conclusions too, replacing rubric codes or internal terminology from materials.

## Output

Write `names.json`:

```json
{"names": {"g12": "Add unit tests", "g14": "Run regression suite"},
 "also": {"g9": {"name": "Edit schema config", "why": "New sibling g15 also edits config; distinguish the two"}},
 "results": {"g12": "Coverage reached 80%", "g3": "", "c1": "Held, peak 227"}}
```

- `names` includes only `[NEEDS NAME]` targets; `also` is written only when renaming an existing box (`{}` otherwise).
- `results` includes only `[NEEDS CONCLUSION]` goals and constraints.

When done, read sibling names and conclusions at each level together: can a reader tell cleanly what each block did and how it turned out?
