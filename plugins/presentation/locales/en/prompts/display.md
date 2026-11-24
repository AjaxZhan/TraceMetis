# Box Titles and Conclusions: Display Guide

Once the goal tree is finalized, write a concise **title** and **one-line conclusion** for every node shown in the viewer. Write for the reader described in `GOAL_DEFINITION.md` Section 6.

## Input and Output

- Input: the finalized goal tree, action stream, and reference materials.
- Output: a JSON object covering every node and its versions (follow the exact wire schema requested at the end of this prompt).
- Cover every goal and every constraint. For any goal with `versions`, cover each version in order.
- Never alter the tree structure.

## Titles (`title`)

A reader identifies what a block does at a glance from its title.

- **Verb + object**, stating what this block does: **2–4 words, at most 24 characters**, no trailing period.
- **Never repeat what the parent block already says.** Show only what distinguishes this child from its siblings.
- **Loop iterations write only `"Round k"`.**
- **Attempts state how the approach differs** (where or how it ran), never the outcome.
- **Keep parallel phrasing across siblings** at the same level (e.g., all imperative verb phrases).
- Omit filler modifiers, outcomes, and numbers. Use plain reader language rather than raw trace identifiers.
- **Use concrete, observable verbs** (`Read`, `Audit`, `Draft`, `Review`, `Compile`), never vague meta-verbs (`Handle`, `Process`, `Advance`, `Clarify`).
- Rewrite fresh from the working `name` following the rules above.

## Conclusions (`result`)

A reader learns how a block turned out from its one-line conclusion.

- **State a crisp factual outcome, not a full sentence.** **At most 36 characters for goals** (**at most 48 characters for constraints**), no trailing period.
- **Pick the single fact the reader cares about most**, in this order:
  1. When unachieved or failed: why it failed or by how much it fell short;
  2. When a key number exists: state the metric, score, or count;
  3. Otherwise: the primary finding, artifact, or state change.
- **Never narrate routine process** (`"Read files"`, `"Updated draft"`, `"Logged notes"`).
- **Report comparable facts across parallel siblings** so the reader can scan across them.
- Do not repeat the title, and do not describe incidents here.
- **Every number must come literally from the input summaries, evidence, or actions** — never invent numbers.
- A root goal's conclusion states the overall outcome of the run. A constraint's conclusion states whether it held.
- Replace internal rubric codes or skill jargon with plain domain terms.

## Goal Versions (`versions`)

When a goal has versions, each version gets a `title` (at most 24 characters) and a `line` (at most 60 characters, no trailing period):
- `v0` states the core request and key constraint from the user's initial words (no file paths).
- Later versions list only the 2–3 most important newly added requirements separated by ` · `.

## Self-Check

- Reading only the titles, can someone tell what parts the run broke into and in what order?
- Looking at each block's title and conclusion alone, is its role and outcome immediately clear?
