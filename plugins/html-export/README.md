# Offline HTML exporter

`@tracemetis/html-export` implements plugin API 1's `exporter` capability.
Its default export is a `PluginDefinition` named `tracemetis.html-export`, with
one dependency, `{ store: 'store' }`. It writes a `text/html` artifact through that
store and returns the content-addressed `ArtifactRef`. The host controls where
the artifact is published.

```sh
npm run build
npm start -- export-html examples/g5c/anyagent/session.goals.json \
  --actions examples/g5c/anyagent/session.actions.jsonl \
  --out examples/g5c/anyagent/session.html --title "G5-C · AnyAgent"
```

The page opens directly from disk. All styles, code and data are embedded; there
are no remote fonts, scripts, model calls or Python dependencies.

## Inputs and configuration

The service accepts the existing `ExportInput` / `SessionView` contract, including
multiple sessions from the same run. A session selector preserves each session's
selection and expansion state. Snapshots, action coverage, session identities,
presentation targets and snapshot revisions are validated before export. Invalid
input fails before a new artifact is written.

Configuration accepts `title` and `expandThreshold` (a fraction from 0 to 1,
default `0.5`). No other keys are accepted. `parseActions`, `parseEvents`,
`parsePresentation`, `defaultPresentation`, `buildPage` and `renderGoalHtml` are
also exported for hosts that need file parsing or an in-memory preview.

The CLI requires a snapshot, its normalized actions JSONL and `--out`. Optional
`--presentation` loads a `Presentation` document; without it, titles, outcomes and
version requirements are copied from the snapshot. It does not shorten or rewrite
them. Optional `--events` loads normalized events JSONL, such as the events file
written by `tracemetis trajectory`. Action inspection then shows supplied event
text/payload and raw source locators. Reasoning events are excluded from the page.
Source URIs in evidence are displayed as text; the exporter never follows them or
reads additional files. Missing raw events are identified in the action dialog.

CLI output is staged beside the destination and renamed only after successful
export. A validation failure leaves an existing HTML file intact. Output cannot
use an input file's path.

## Rendering rules

The layout follows the Python process page in `integrations/echo_controller` and
the view rules in `GOAL_DEFINITION.md` section 6:

- Derive nesting only from `parentId`. Keep side goals and constraints in separate
  groups; show each constraint's scope in its details.
- Order siblings by explicit precedence/dependency edges; break ties by their
  earliest action. Time never creates a parent or dependency.
- Keep root structure visible. Expand a branch if it owns more than half of the
  main-track actions, contains an incident, or has an unsuccessful outcome in its
  subtree. Other branches start collapsed. The threshold is configurable because
  the definition leaves “most actions” open; one half follows the Python model.
- Spread a majority branch with multiple children into columns. Show an arrow
  only when adjacent nodes have an explicit ordering relation.
- Segment the root header by semantic versions, starting a new segment after the
  child that produced that version. Versions with no remaining child segment stay
  available in the detail panel.
- Distinguish direct action assignments from descendant actions in the timeline
  and counts. Include constraint assignments and explicitly unassigned actions.
- Keep titles and result summaries separate. Put incidents in their own section;
  keep attribution reasons, evidence and alternative readings in folded audit
  details. Reader-provided sections support text, lists, fields, tables and quotes.
- Action links open full descriptions, attribution rationale and supplied raw
  events. Search and an unassigned-only filter cover the entire action stream.

Expansion, selection and sorting affect the view only. Accepted snapshots and
presentations are not modified. Export is deterministic for identical inputs and
configuration. Live revision polling and automatic presentation writing remain
separate work.

## SDK integration

```ts
import html from '@tracemetis/html-export';
import { PluginRegistry } from '@tracemetis/runtime';

// The host supplies store, lifetime (signal/logger), input and runContext.
const instance = await html.create(html.parseConfig({ title: 'My run' }), { store }, lifetime);
const exporters = new PluginRegistry('exporter');
let unregister;
try {
  unregister = exporters.register(html.manifest, instance.service);
  const artifacts = await exporters.resolve(html.manifest.id).export(input, runContext);
  // Read artifacts through store; publish them at the host's chosen destination.
} finally {
  unregister?.();
  await instance.dispose();
}
```

The plugin does not own or close its injected store. Disposal is idempotent and
aborts its lifetime; cancellation also follows the host and run signals. The CLI
loads this plugin explicitly. General configuration-driven plugin loading remains
a runtime milestone.

Run `npm run check` for rule, validation, escaping, lifecycle and CLI integration
tests. Package `assets/page.css` alongside `dist/` when distributing the plugin.
