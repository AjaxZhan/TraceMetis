# Plugins

## Read a trajectory

After `npm ci` and `npm run build`, run this example from the repository root.
Supply `codex` and a rollout or exec JSONL path to read a Codex session.

```sh
node --input-type=module - claude-code examples/g5c/raw/session.jsonl <<'JS'
import { claudeCodeSource, codexSource, groupActions } from '@tracemetis/trajectory';

const [format, file] = process.argv.slice(2);
const source = { 'claude-code': claudeCodeSource, codex: codexSource }[format];
if (!source) throw new Error('Expected claude-code or codex');
const context = {
  runId: 'local',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const events = [];
for await (const batch of source.read({ uri: file, locator: 'file' }, context)) {
  events.push(...batch.events);
}
console.log(JSON.stringify(groupActions(events), null, 2));
JS
```

The default exports of `@tracemetis/trajectory/claude-code`,
`@tracemetis/trajectory/codex` and `@tracemetis/trajectory/actions` implement the
plugin SDK. The first two provide `TraceSource`. The third provides a session
stage from `trace.events` to `trace.actions`.

- **Claude Code** reads transcript messages and content blocks. Tool calls carry
  their names and arguments. Results retain their output, native call ID and
  reported error flag. Recorded thinking stays in separate events.
- **Codex** reads local rollout JSONL starting with `session_meta`, and
  `codex exec --json` streams starting with `thread.started`. Rollouts use
  `response_item` as the transcript and read turn IDs from `turn_context` or
  task-start events. This counts each observation once when the log also contains
  UI event mirrors. Exec streams use tool start/completion records and completed
  agent messages. Each format exposes the observations its recorder captured.
- **Evidence and replay** use a path or file URL for one explicitly supplied
  append-only file. Each event has a half-open UTF-8 byte range into that file.
  Each read captures its end position. An incomplete final record remains pending
  for the next read. A malformed newline-terminated record reports its byte
  position. Pass a previously committed batch cursor as the third argument to
  resume. Group the accumulated events of each session, including earlier reads,
  so late tool results can attach to an earlier action.
- **Grouping** follows the Python prototype's rule for consecutive calls of the
  same tool in one session, agent and turn. Writes and plan updates remain
  separate. Results attach by call ID within the same scope. Orphan results
  have their own action. Reasoning remains available in the events for a
  checker. Each action's ID is its first event's ID.

For an independent attribution check, import `createActionIntentCheck` from
`@tracemetis/core`. It returns a session check that reads `trace.events` and
`trace.actions`. Supply the reviewer's ID, version, execution mode, target
(such as `analysis.snapshot`) and a `check(snapshot, { actions, intents }, context)`
callback returning validation issues. The callback is the point at which to
inspect an association during debugging.

An intent excerpt identifies the reasoning event and its raw source, the next
assistant message or tool call in the same agent and turn, and the action that
contains it. The extractor checks the last three sentences of the last paragraph
for English or Chinese intent cues. It marks the prototype's last-sentence
fallback explicitly. A fallback is context for the reviewer and may simply
describe an observation. Blank or redacted reasoning yields no excerpt.
Across an append, pass the full session events and current actions to the check.

These entry points take explicit files. Discovery of related files, live
watching and end-to-end goal analysis are later milestones.
`template` demonstrates the SDK package shape. See the
[plugin authoring guide](../docs/plugins.md).

## Resume a trajectory

```sh
npm start -- trajectory codex /path/to/rollout.jsonl --work_dir /path/to/work
```

The CLI creates its work directory on first use. It chooses the explicit
`--work_dir` first, then `TRACEMETIS_WORK_DIR`, then `~/.tracemetis`.
The earlier `--checkpoint` spelling is accepted as an alias.

For a session recorded in `/Users/arch/Personal` with input `sample.jsonl`,
the work directory contains:

```text
projects/-Users-arch-Personal/
  sample.events.jsonl
  sample.actions.jsonl
  sample.actions_view.md
  .history/sample/<revision>/
```

Each JSONL line holds one normalized event or grouped action. The Markdown
lists actions in order and leaves reasoning to the independent checker.
Each revision keeps its own files under `.history`; the files at project level
show the latest revision. The CLI reports the action view path in `actionsView`.
The adapter takes the first absolute working directory recorded by Claude Code
or Codex. Logs that omit it (including some Codex exec streams) use the input
file's parent directory. A short hash distinguishes colliding directory names
or different input logs with the same stem in one project.

Repeat the command with the same append-only file and work directory. The CLI selects
the run by the format and absolute input URI, restores its events and actions
and passes the saved cursor to the adapter. It rebuilds actions for sessions
with new events. Checkers derive intents from the restored prefix and the new
events together. This preserves intent evidence that precedes its action across
a restart. A read with no changes returns the existing revision.

`updateTrajectory(format, file, context, store?)` exposes the same operation
in code. It returns the sessions with their events and actions, the count of
newly read events, and the optional committed checkpoint. Supply a
`LocalArtifactStore` from `@tracemetis/local-store` and close it after use.
Callers choose a stable `context.runId` for each input.

The directory stores full event/action arrays for changed sessions under
`artifacts/<sha256>`. Each `runs/<run-id-hash>/<revision>/checkpoint.json`
records the cursor and references to those files. Each new revision is written
in a temporary directory and published by atomic rename. Readers ignore
temporary entries left by interrupted writes. A failed parse or stale commit
leaves the last committed checkpoint available.

The adapter checks the input file identity and cursor bounds on resume.
If you replace the log at the same path, run the trajectory command on the new
file with `--work_dir <new-directory>` to rebuild from the beginning.

Run `npm test` for the Claude Code sample and a sanitized Codex restart case.
To repeat the Codex test with a local single-session rollout that includes
readable reasoning and a later action, set `TRACEMETIS_TEST_CODEX_ROLLOUT` to
its path. The test appends to a temporary copy and compares full actions and
check-only intent associations with a one-shot read.

## Web app and offline pages

`@tracemetis/web` serves the local web app (`tracemetis serve`), the temporary viewer
that `analyze` opens, and offline pages. Its `tracemetis.web-export` exporter plugin
has an explicit `store` dependency and renders validated `SessionView` inputs, with
their timeline frames, without reading source paths or invoking a model. The CLI
supplies sessions, analyses and configuration through the `WebHost` interface.
See the [web plugin guide](web/README.md).
