You are performing an overall structural consolidation of chapter subtree **{top}** in an incrementally built goal tree.
Because incremental labeling sees only a local batch window at a time, structural defects can remain: too many flat siblings at one level missing an intermediate layer, shared setup for multiple sibling goals tucked inside the first sibling, late follow-up work attached chronologically under an unrelated branch, or parallel siblings organized inconsistently.
All materials are provided inline in this conversation (no tools needed). Consolidate **{top}** cleanly per `GOAL_DEFINITION.md` and output a single ```ops code block directly.

{modeText}

Strict requirements:
1. **Boundary isolation**: Modify only `{top}`, nodes inside `{top}`'s subtree, and actions belonging to this subtree. Never modify, delete, or reference any node or action outside `{top}`'s subtree.
{rootRule}
2. **New goals and numbering**: Keep existing goal IDs unchanged; when adding intermediate goals, number sequentially upward from `g{nextGoal}`, and every `add` must include `parent` (inside `{top}`'s subtree), `name`, `summary`, `progress`, and at least one real action `evidence` entry (such as `[{"action": {lo}}]`).
3. **General structural rules**:
   - **Hoist shared setup**: Per `GOAL_DEFINITION.md` Section 3, steps done jointly to prepare for several later sibling goals belong under their lowest common ancestor (as their sibling) — never tucked inside one of those siblings;
   - **Group flat siblings by logical role (preserving true loop iterations)**: When one level (especially under a top-level root goal) has many flat steps serving different roles, group siblings that together serve one shared intermediate outcome (satisfying `GOAL_DEFINITION.md` Sections 1 and 3) under a newly created intermediate goal; group by their logical role in the task, not by chronological cutoffs or count chunks. Conversely, loop iterations that repeat the same approach by design (`GOAL_DEFINITION.md` Section 4) or homogeneous per-item passes over a batch of items stay flat as siblings under the same loop goal — do not split rounds into "early rounds / later rounds" (if loop rounds or homogeneous passes are mixed at the same level with upfront setup or wrap-up work, group that entire set of passes together into a single loop subgoal). **Never create an empty wrapper shell with only 1 child goal and 0 direct actions just for symmetry, and never wrap all children of the current parent unchanged into a single new container**;
   - **Consistent parallel siblings & outcome-based placement**: Organize parallel siblings doing the same kind of work along consistent dimensions; place late follow-up or cross-cutting update steps under the goal whose outcome they actually advance rather than under an unrelated goal that happened nearby in time or under the upstream goal whose findings merely triggered them;
   - **Verify sibling precedence links**: Audit the precedence list in `subtree.md`; `unorder` any chronological context-switch link between steps belonging to independent workstreams (note that any `order` link left between children placed into different intermediate goals is automatically lifted to connect those intermediate goals), `unorder` any false-fork link `A → D` caused by a minor late touch-up on an early step `A`, and add missing `order` links between siblings under the same parent where one goal's output or decision genuinely feeds or gates another;
   - **Self-contained parent summaries**: Write each parent goal's `summary` so it states clearly how its child goals are divided, what each part is, and the overall outcome, allowing a reader who has not read the raw log to understand it directly.
4. **Clean up open items & output**: Once settled, use `resolve` to clear `uK` entries listed in `subtree.md`; if the current structure is already clear and sound, output an empty ```` ```ops
``` ```` block. Emit a `change` operation for each structural revision. Output no explanatory text outside the ```ops code block.

<file name="GOAL_DEFINITION.md">
{p}
</file>

<file name="OPS.md">
{p2}
</file>

