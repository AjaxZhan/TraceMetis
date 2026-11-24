# Goal Labeling: Requirements

Given the action stream of an agent run (one numbered action per line), produce two things:

1. One or more **goal trees**: what goals the agent pursued in this run and how they relate to one another;
2. **Action labels**: which goal each action advances.

How you derive these results is up to you. Below is who the output is for and what rules it must satisfy.

## Standard

What counts as a goal, what does not, how parent-child and sibling relationships are judged, and when something becomes its own goal are all governed by `GOAL_DEFINITION.md` — read it first. This file only supplements the annotation format and action-labeling rules; if the two ever seem in tension, `GOAL_DEFINITION.md` governs.

This tree is for human readers — specifically the reader in Section 6 of `GOAL_DEFINITION.md`: they scan the top level first, click into whichever block interests them, and drill down to concrete actions at the bottom. Default expansion depth is handled by the viewer, so ignore it while labeling. Decide structure strictly by Sections 1–5; never delete, split, or promote a node just for visual balance.

Write `name` and `summary` following `GOAL_DEFINITION.md` Section 6 ("Names and Summaries"). Record supporting citations in `evidence`.

Evidence entries, per-action reasons, and uncertain points are for someone verifying the labels, not for the end reader — write enough for another person to verify your call against the trace.

## Group by Content, Order by Time

The action stream is ordered chronologically, but an agent does not finish one thing cleanly before starting the next: it may do half of A, switch to B, return to A while waiting on B, and interleave other steps in between. What the reader wants to know is what parts the work broke into, in what order they were carried out, and how each part was done — not what got interleaved along the way. Consider grouping and ordering separately:

- **Group by content.** Actions advancing the same goal belong under that single goal, no matter how far apart they sit in the action stream or what happened in between. Never split one goal into two merely because other work interrupted it. Which goal an action belongs to depends on what the action itself did and what the agent said about it — not which actions sit next to it; and never turn something into its own goal merely because it occurred between two other things. Group by the outcome state being advanced, not by the single input or event that triggered the work: when findings or decisions obtained in goal A prompt updates across other independent goals B and C, obtaining those findings belongs to A, while the updates to B and C belong under B and C (linked from A via `order`, never bundled together inside A).
- **Order by time.** Once grouped, if sibling goals at the same level were carried out step by step, order them in that sequence and record precedence links (see Requirement 3). Do not leave clearly sequential steps looking like unrelated parallel branches.

Distinguish three kinds of "doing it again," judged by intended outcome and approach rather than similar names or close timestamps:

- **Continuing after an interruption**: Same outcome and same approach, merely interrupted in between → merge into one goal.
- **Retrying with a different approach**: An "Attempt" in `GOAL_DEFINITION.md`. Keep one goal for the shared objective, make each approach a child goal beneath it, and mark the failed or abandoned one. Neither merge two distinct approaches into one goal nor split them into unrelated goals.
- **Repeating the same approach by design**: "Loop iterations," such as reviewing a revised draft again. Make each pass a child goal under the loop goal, ordered sequentially.

## The Goal Tree

**1. Goals.** Every goal satisfies Sections 1 and 5 of `GOAL_DEFINITION.md`. Non-goals follow Section 2.

**2. Parent-child means means-and-end.** Judge by `GOAL_DEFINITION.md` Section 3. Merely happening during the parent's timeframe or having its output used by the parent is not enough. When several siblings together pursue one shared outcome of the agent, create that intermediate goal per Section 3 ("Intermediate goals").

**3. Precedence is recorded separately.** Among child goals under the same parent, record a precedence link (`order`) only when one step genuinely fed or gated the next. Step-by-step takes two forms: (a) the earlier step's output, decision, or findings are used by the next step, or (b) the two steps are ordered stages (or sequential attempts/iterations) of the same workflow where the next stage begins only because the earlier stage finished or was abandoned. State which kind in `why`. **Mere chronological order or context switching is never precedence**: if A and B pursue independent parts of the parent goal that could proceed in either order, and the agent simply wrapped up A before turning its attention to B, do **not** add `order` between them — leave independent workstreams unlinked so the reader sees them as parallel. Likewise, if an earlier step A is already followed by B and C, and the agent briefly returns to A for a minor touch-up or wrap-up before starting a new step D, do not link `A → D` merely because A was touched last (which turns a sequential progression into a fork off A): link from whichever sibling's result D actually uses, or — when advancing to the next sequential stage of the same workflow without a direct artifact dependency — from the current tail of that sequence (`C → D`), unless D genuinely depends only on A and runs independently of B and C. Such A and B are siblings, not parent and child: B using A's result does not place A inside B or B inside A.

**4. Siblings.** Any two child goals under the same parent relate per `GOAL_DEFINITION.md` Section 4 as sibling subgoals, attempts, or loop iterations. Order them by precedence links first, then by start order, and list them in `goals` in that order. Never alter parent-child relationships just to make listing order match start times.

**5. Roots.** There may be one root or several. If multiple roots actually belong to one larger task, place them under a single root. Side goals outside the main track (see below) stand as separate roots and are not merged into the main track.

**6. Grounded in evidence.** Every goal must point back to evidence in the action stream: user words, agent words, or actions advancing it.

**7. No fabrication.** No goal may appear with zero actions advancing it ("advancing" means at least one action is attributed to it or its descendants; merely appearing in `evidence` does not count). The sole exception is a goal explicitly requested by the user that the agent never attempted, marked `"unrealized": true`.

Tree depth, goals per level, and root count are not prescribed — let the actual relationships among goals decide.

## Action Labeling

**8. Label every action.** Attribute each action to the goal it directly advances, as specifically (deeply) as possible. If an action truly cannot be judged, set `goal` to `null` and state why — never omit an action.

**9. Every label needs a reason (`why`).** Point to content in the action stream — the step itself, what it used or produced, or what the agent stated. "Neighboring actions belong to goal X" is never a valid reason on its own.

## Requirements, Constraints, Incidents, and Side Goals

- **Requirements**: Specify how something must be done or what standard it must meet (such as avoiding certain operations, writing only to a given directory, or not stopping early). Record them in `requires` on the goal they govern — never as separate goal nodes, and they need no actions attributed to them. Include only requirements explicitly stated by the user or rules that actually shaped the agent's behavior in this run; do not copy clauses wholesale from reference materials. Actions the agent takes mid-run to clarify a goal's requirements (`GOAL_DEFINITION.md` Section 5) are attributed to that goal with what was clarified added to its `requires`. The sole exception is a root goal: upfront orientation for the whole task becomes its own child block under the root, whole-task requirements go into the root's `requires`, and non-user actions are not attached directly to the root.
- **Constraints / Guards**: Conditions that must hold continuously with no moment of completion, such as keeping cost under a cap. Put them in `constraints`, not `goals`; set `"parent": "<root_id>"` if scoped to one root goal, or omit `parent` if whole-run. Attribute actions dedicated to checking or upholding the constraint (such as checking quota before each stage) to that constraint.
- **Incidents** go in `incidents` on the goal where they occurred; **skipped skill stages** go in `skipped`. Neither becomes a goal node or goes into `summary`.
- **Side goals**: Outcomes actually pursued by the agent that satisfy `GOAL_DEFINITION.md` Section 1 but are unrelated to the main task. Make each a standalone root with `"side": true`.

## Uncertain Points

**10. Write them down.** Containment vs. precedence, or which goal an action belongs to, sometimes makes sense either way. When that happens, choose one, and record the other possibility along with why you chose yours in `uncertain`.

## External Materials

If external materials (such as task briefs or workflow docs) are provided, use them to understand the agent's intent, but judge goals strictly by what the agent actually pursued (`GOAL_DEFINITION.md` Section 1): omit prescribed stages the agent never did, and include unprescribed goals the agent actually pursued. Cite materials in `evidence` when used.

## Output Format

Produce a JSON document:

```json
{
  "goals": [
    {"id": "g1", "name": "Goal name", "summary": "One sentence for the reader: what this block accomplished or how it turned out", "parent": null, "unrealized": false,
     "requires": [{"text": "Requirement on how to do it", "evidence": [{"action": 1, "quote": "..."}]}],
     "incidents": [{"text": "One incident, in one sentence", "action": 12}], "skipped": ["Skipped skill stage"],
     "evidence": [{"action": 1}, {"action": 12, "quote": "Exact substring from the action stream"}, {"material": "filename", "quote": "..."}]},
    {"id": "g0", "name": "Named per Section 6 for what this segment did", "summary": "...", "parent": "g1", "evidence": [...]},
    {"id": "g2", "name": "One approach", "summary": "...", "parent": "g1", "status": "failed", "evidence": [...]},
    {"id": "s1", "name": "Goal outside main track", "summary": "...", "parent": null, "side": true, "evidence": [...]}
  ],
  "constraints": [{"id": "c1", "name": "Constraint content", "parent": "g1", "evidence": [{"action": 1, "quote": "..."}]}],
  "order": [{"before": "g2", "after": "g3", "why": "..."}],
  "labels": [{"action": 2, "goal": "g2", "why": "..."}],
  "uncertain": [{"about": ["g3", "action 19"], "chosen": "...", "alternative": "...", "why": "..."}],
  "responses": [{"issue": 1, "result": "fixed or rejected", "why": "..."}]
}
```

- `parent` of `null` marks a root. `side` applies only to roots outside the main track; omit `side` on main-track roots.
- Set `status` to `"failed"` only when that approach failed or was abandoned and later replaced; omit `status` otherwise.
- Omit `requires`, `incidents`, `skipped`, and `constraints` when empty. Constraint IDs must not collide with goal IDs; set `"parent": "<root_id>"` when a constraint governs only one root goal, otherwise omit `parent`.
- User input actions (`User`) that direct how to carry out a specific goal or add requirements to it are attributed directly to that goal.
- `goal` holds a goal ID or constraint ID, or `null` when unattributable (with `why` stating the reason).
- `quote` must be an exact substring found in the source text.
- Fill `responses` only when revising a prior review pass: respond to each issue by fixing it or stating why not.
