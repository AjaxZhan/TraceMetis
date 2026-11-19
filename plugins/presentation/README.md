# Presentation stages

This package supplies two independently registered `stage` plugins. Both declare
`{ model: 'model' }` and receive a `ModelProvider` from the host.

| Module                             | ID                                | Output                  |
| ---------------------------------- | --------------------------------- | ----------------------- |
| `@tracemetis/presentation`         | `tracemetis.presentation-display` | `presentation.display`  |
| `@tracemetis/presentation/details` | `tracemetis.presentation-details` | `analysis.presentation` |

Both read `analysis.snapshot`, `trace.actions`, `trace.events` and
`presentation.materials`. Details additionally reads `presentation.display`.
Outputs retain the snapshot's IDs, revision and action attribution.

Configure `{ model, directory, concurrency?, maxOutputTokens?, retryOutputTokens?, targets? }`.
`targets` limits the details stage to these goal and constraint IDs (with or without the
`<sessionId>/` prefix, matched by `wantsDetail`); the other nodes keep their display text
and no model call is made for them. Without it every node gets a card. `directory` is
the audit directory; the host must serialize writers to it. Concurrency defaults
to 3 (maximum 8); output limits default to 8,000 tokens per call. An explicitly
larger `retryOutputTokens` cap (at most 32,000) applies only to new attempts of
incomplete jobs; completed results remain reusable. The CLI exposes this as
`--retry_output_tokens` for recovery. The CLI registers
the stages explicitly; general plugin configuration loading is still separate
work. The CLI binds AnyAgent; embedding hosts may inject another provider with
`openConversation(context)`.

## Original workflow and wire format

`prompts/` contains byte-for-byte copies of `DISPLAY_TEXT.md` and the three
`panel/prompts/` instructions. The stages append structured output schemas:

1. **Display:** one independent conversation sees the fixed tree, actions and
   reference materials, and returns all short titles, conclusions and version
   labels. Validation checks coverage, lengths, evidence references and that
   result numbers occur in the supplied text. ASCII counts as half a character.
   When the goal run already wrote box names and results (`display.json`, the
   `NAMES.md` format), `presentationFromNames` builds this layer from them
   without a model call: the name becomes the title, and the result becomes the
   summary claim with the goal's outcome evidence. `analyze` uses this path.
2. **Reader questions:** one new conversation per node receives the node,
   its parent/descendants, relevant actions, reference materials and bounded
   raw-event excerpts. It identifies the local facts a business reader needs.
3. **Fact card:** the same conversation answers those questions as named
   sections with individually identified facts and evidence references.
4. **Layout:** the same conversation chooses paragraphs, lists, fields or tables
   using fact IDs. The program fills in the original text. Every section stays
   in order and every fact occurs exactly once in its section. A lead conclusion
   appears above the sections. There is no model-authored rewriting in this turn.

Thus each node still has **three model turns**, matching the Python/Skill flow.
The third turn returns a layout plan instead of rewritten Markdown, making
fact retention mechanically enforceable. The audit directory also contains
`questions.md`, `card.md` and `restructured.md` for direct comparison with the
prototype. JSON validation failures receive bounded corrections in the same
conversation; these are additional calls, not extra detail stages.

Agents have tools disabled and distinct native sessions. Raw reasoning events
are excluded. Per-node event excerpts are limited to 48,000 characters total
and 4,000 per event, with explicit truncation flags. Reference documents and
action summaries remain available. Evidence-reference checks establish valid
links, not semantic truth; the three-turn flow does not add an independent fact
review. A `reported` claim remains an agent report.

## Recovery and audit

Each job stores its input hash, numbered attempts, complete requests/responses,
conversation/invocation IDs, validation results and accepted result hash.
Completed jobs are revalidated and reused. An interrupted node keeps its attempt
and restarts all three turns in a **fresh** conversation. Partial native-session
resume is not implemented here. Changed inputs, prompts or accepted content are
rejected instead of silently reusing stale text.

The CLI requires a fresh `--run_dir`, or explicit `--resume` with matching inputs,
client, model and service binding. A `.running` lock prevents concurrent writers;
remove a stale lock only after verifying its recorded process has stopped.
AnyAgent records stay under `~/.tracemetis/agents/` (or `--state_dir`), separately
from shareable run artifacts. Credentials are not written into the audit manifest.
When using native authentication instead of a named service, the manifest records
native mode; changes to external native configuration cannot be detected.

Final `Presentation` and HTML are emitted only after every target node passes. Individual
files are atomically replaced, but the two-file publication is not a transaction.
The final report counts saved responses and failed requests, including repairs
and older attempts. Token figures cover returned responses; usage missing from
failed SDK calls is marked incomplete. Gateways may report zero input tokens.

Model selection is optional: absent overrides use the Agent’s user configuration
and authentication. Native configuration and transcript locations are unchanged
by `--state_dir`.
