import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { DiscoveredTrace, RunContext, TraceEvent } from '@tracemetis/core';
import { LocalArtifactStore } from '@tracemetis/local-store';
import {
  antigravityHead,
  antigravityRoots,
  antigravitySource,
  claudeHead,
  codexHead,
  cursorHead,
  documentFacts,
  extractSubagents,
  groupActions,
  originFile,
  resolveSubagentLogs,
  traceName,
  updateTrajectory,
  workbuddyHead,
} from '@tracemetis/trajectory';
import { SessionLibrary } from '../packages/cli/dist/library.js';

const ctx: RunContext = {
  signal: new AbortController().signal,
  runId: 'test',
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
const iso = (second: number) => new Date(Date.UTC(2026, 10, 25, 3, 0, second)).toISOString();

const PARENT = '5c3ba9d1-6beb-4034-8799-32a0c74184e1';
const CHILD = 'f8d929e6-8e79-4b2d-9d81-c50b783813f1';

const step = (index: number, type: string, fields: Record<string, unknown> = {}) => ({
  step_index: index,
  source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : type === 'SYSTEM_MESSAGE' ? 'SYSTEM' : 'MODEL',
  type,
  status: 'DONE',
  created_at: iso(index),
  ...fields,
});
const stamp = 'Created At: 2026-11-25T11:00:00+08:00\nCompleted At: 2026-11-25T11:00:01+08:00\n';
/** The app writes the creation and completion times above a tool's output, twice. */
const output = (index: number, text: string, fields: Record<string, unknown> = {}) =>
  step(index, 'GENERIC', { content: stamp + stamp + text, ...fields });
const request = (index: number, text: string) =>
  step(index, 'USER_INPUT', {
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-25T11:00:00+08:00.\n</ADDITIONAL_METADATA>`,
  });
const planner = (index: number, fields: Record<string, unknown>) =>
  step(index, 'PLANNER_RESPONSE', {
    model: 'gemini-a-high',
    input_tokens: 10,
    cache_read_tokens: 0,
    output_tokens: 2,
    ...fields,
  });
const call = (name: string, args: Record<string, unknown>) => ({ name, args });
const system = (index: number, inner: string) =>
  step(index, 'SYSTEM_MESSAGE', {
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${inner}\n</SYSTEM_MESSAGE>`,
  });
const message = (index: number, sender: string, text: string) =>
  system(
    index,
    `[Message] timestamp=2026-11-25T03:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}`,
  );

function parent(workspace: string) {
  const file = join(workspace, 'src', 'parse.ts');
  return [
    request(0, 'Fix the parser'),
    planner(1, {
      thinking: 'Read the parser first.',
      content: 'Looking at the parser.',
      tool_calls: [
        call('read_file', { Path: file }),
        call('run_command', { CommandLine: 'npm test', toolSummary: 'Run the tests' }),
      ],
    }),
    output(2, 'Showing lines 1-2 of 2\n1: export function parse() {\n2: }'),
    output(3, 'Command exited with code 1.\n\nCommand output:\n1 failing'),
    system(4, 'Reminder: work efficiently.'),
    planner(5, {
      tool_calls: [
        call('edit_file', { Path: file, Target: 'parse()', Replacement: 'parse(text)' }),
        call('run_command', { CommandLine: 'npm run build', toolSummary: 'Build' }),
      ],
    }),
    output(6, `Made 1 replacement in ${file}`),
    output(
      7,
      `Tool is running as a background task with task id: ${PARENT}/task-7\nTask Description: npm run build`,
      { status: 'RUNNING' },
    ),
    planner(8, {
      tool_calls: [
        call('invoke_subagent', {
          TypeName: 'research',
          Role: 'Parser Researcher',
          Prompt: 'Find other parsers.',
          Model: 'flash',
        }),
      ],
    }),
    output(
      9,
      `Created the following subagent:\n{\n  "conversationId": "${CHILD}",\n  "workspaceUris": []\n}`,
    ),
    message(
      10,
      `${PARENT}/task-7`,
      `Task id "${PARENT}/task-7" finished with result:\nCommand exited with code 0.\n\nCommand output:\nbuilt`,
    ),
    message(11, CHILD, 'Found two parsers.'),
    planner(12, { content: 'Done.' }),
    // The person rewound the conversation to its first message and asked again.
    request(0, 'Fix the parser properly'),
    planner(1, {
      tool_calls: [call('write_file', { Path: file, Content: 'export function parse(text) {}\n' })],
    }),
    output(2, 'Created file.'),
  ];
}

const child = [
  message(0, PARENT, 'Find other parsers.'),
  planner(1, { content: 'Found two parsers.' }),
  message(2, PARENT, 'Also look for tokenizers.'),
];

/** An Antigravity CLI home with a conversation, the subagent it started and their summaries. */
async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'antigravity-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work', 'parser');
  const app = join(root, 'antigravity-cli');
  const brain = join(app, 'brain');
  const transcript = (id: string) =>
    join(brain, id, '.system_generated', 'logs', 'transcript_full.jsonl');
  const session = transcript(PARENT);
  const subagent = transcript(CHILD);
  await mkdir(join(brain, PARENT, '.system_generated', 'logs'), { recursive: true });
  await mkdir(join(brain, CHILD, '.system_generated', 'logs'), { recursive: true });
  await writeFile(session, jsonl(parent(workspace)));
  await writeFile(subagent, jsonl(child));
  // Scratch files beside a transcript are not conversations.
  await mkdir(join(brain, PARENT, 'scratch'), { recursive: true });
  await writeFile(join(brain, PARENT, 'scratch', 'notes.jsonl'), jsonl([{ note: 1 }]));
  const db = new DatabaseSync(join(app, 'conversation_summaries.db'));
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')",
  );
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
  const uris = JSON.stringify([pathToFileURL(workspace).href]);
  insert.run(PARENT, 'Parser fix', uris, '');
  insert.run(CHILD, '', uris, PARENT);
  db.close();
  return { root, workspace, brain, session, subagent };
}

async function read(path: string, cursor?: string) {
  const events: TraceEvent[] = [];
  let next: string | undefined;
  let directory: string | undefined;
  for await (const batch of antigravitySource.read(
    { uri: pathToFileURL(path).href, locator: 'file' },
    ctx,
    cursor,
  )) {
    events.push(...batch.events);
    next = batch.cursor;
    directory = batch.sourceDirectory ?? directory;
  }
  return { events, cursor: next!, directory };
}

test('Antigravity transcripts become requests, replies, reasoning and paired tool calls', async (t) => {
  const { workspace, session } = await home(t);
  const { events, directory } = await read(session);
  assert.equal(directory, workspace, 'the workspace comes from the app’s summaries');
  assert.deepEqual(new Set(events.map((e) => e.sessionId)), new Set(['antigravity:' + PARENT]));
  assert.equal(new Set(events.map((e) => e.id)).size, events.length, 'a rewind keeps IDs unique');
  assert.deepEqual(
    events.filter((e) => e.kind === 'user-message').map((e) => [e.text, e.turnId, e.timestamp]),
    [
      ['Fix the parser', 'step:0', iso(0)],
      ['Fix the parser properly', 'rewind:1/step:0', iso(0)],
    ],
    'the request is read from <USER_REQUEST>; the rewound conversation is a turn of its own',
  );
  assert.deepEqual(
    events.filter((e) => e.kind === 'unknown').map((e) => e.text!.split('\n')[0]),
    [
      '<ADDITIONAL_METADATA>',
      'Reminder: work efficiently.',
      `Tool is running as a background task with task id: ${PARENT}/task-7`,
      '<ADDITIONAL_METADATA>',
    ],
    'the app’s context and notices are kept apart from requests',
  );
  assert.equal(events.find((e) => e.kind === 'reasoning')?.text, 'Read the parser first.');

  const actions = groupActions(events);
  assert.deepEqual(
    actions.map((a) => a.description),
    [
      'Fix the parser',
      'Looking at the parser.',
      'read_file: src/parse.ts',
      'run_command: Run the tests [1 failed]',
      'edit_file: src/parse.ts',
      'run_command: Build',
      'invoke_subagent: [research] Parser Researcher',
      `AgentReport: Subagent ${CHILD} reported: Found two parsers.`,
      'Done.',
      'Fix the parser properly',
      'write_file: src/parse.ts',
    ],
  );
  const build = actions[5]!;
  const finished = events.find(
    (e) =>
      e.kind === 'tool-result' &&
      e.text === 'Command exited with code 0.\n\nCommand output:\nbuilt',
  );
  assert.ok(build.eventIds.includes(finished!.id), 'a background tool’s output joins its call');

  const { facts, documents } = documentFacts(events, actions, workspace);
  assert.deepEqual(facts[2]!.reads, ['src/parse.ts']);
  assert.equal(documents[0]!.content, 'export function parse() {\n}', 'line numbers are dropped');
  assert.deepEqual(facts[4]!.writes, ['src/parse.ts']);
  assert.deepEqual(facts[10]!.writes, ['src/parse.ts']);
});

test('a subagent is a conversation of its own that reports back to its parent', async (t) => {
  const { workspace, session, subagent } = await home(t);
  const { events } = await read(session);
  const actions = groupActions(events);
  const found = extractSubagents(actions, events);
  assert.deepEqual(found, [
    {
      id: 'sa-1',
      actionIndex: 7,
      reportActionIndex: 8,
      agentType: 'research',
      description: 'Parser Researcher',
      nativeAgentId: CHILD,
      model: 'flash',
      status: 'completed',
      prompt: 'Find other parsers.',
      report: 'Found two parsers.',
    },
  ]);
  const [resolved] = await resolveSubagentLogs('antigravity', session, found);
  assert.deepEqual(resolved?.child, { format: 'antigravity', path: subagent });

  const own = await read(subagent);
  assert.equal(own.directory, workspace);
  assert.deepEqual(
    own.events.map((e) => [e.kind, e.text, e.turnId]),
    [
      ['user-message', 'Find other parsers.', 'step:0'],
      ['assistant-message', 'Found two parsers.', 'step:0'],
      ['user-message', 'Also look for tokenizers.', 'step:2'],
    ],
    'the agent that started the conversation instructs it as a person would',
  );
});

test('a resumed read continues where the last one ended, across a rewind', async (t) => {
  const { session } = await home(t);
  const whole = await read(session);
  const rows = parent('/unused');
  const lines = jsonl(parent(whole.directory!)).split('\n');
  for (const cut of [5, rows.length - 2]) {
    await writeFile(session, lines.slice(0, cut).join('\n') + '\n');
    const first = await read(session);
    await writeFile(session, lines.join('\n'));
    const rest = await read(session, first.cursor);
    assert.deepEqual([...first.events, ...rest.events], whole.events, `cut after ${cut} steps`);
  }
  await appendFile(session, jsonl([request(3, 'One more thing')]));
  const more = await read(session, whole.cursor);
  assert.deepEqual(
    more.events.map((e) => [e.id, e.kind, e.turnId]),
    [
      [`antigravity:${PARENT}/main/rewind:1/step:3`, 'user-message', 'rewind:1/step:3'],
      [`antigravity:${PARENT}/main/rewind:1/step:3/context`, 'unknown', 'rewind:1/step:3'],
    ],
  );
});

test('discovery lists conversations by their titles; each format claims only its own', async (t) => {
  const { root, brain, session, subagent, workspace } = await home(t);
  const found: DiscoveredTrace[] = [];
  for await (const trace of antigravitySource.discover!(
    { roots: [pathToFileURL(brain).href] },
    ctx,
  ))
    found.push(trace);
  assert.deepEqual(
    found.map((f) => [f.source.uri, f.title, f.request, f.directory, f.startedAt, f.parentSession]),
    [
      [pathToFileURL(session).href, 'Parser fix', 'Fix the parser', workspace, iso(0), undefined],
      [pathToFileURL(subagent).href, 'Find other parsers.', undefined, workspace, iso(0), PARENT],
    ],
    'the app’s title names a conversation; a subagent is titled by its task',
  );
  assert.equal(await claudeHead(session, ctx.signal), null);
  assert.equal(await codexHead(session, ctx.signal), null);
  assert.equal(await cursorHead(session, ctx.signal), null);
  assert.equal(await workbuddyHead(session, ctx.signal), null);
  const claude = join(root, 'claude.jsonl');
  await writeFile(
    claude,
    jsonl([{ type: 'user', sessionId: 's', uuid: 'u', message: { content: 'hi' } }]),
  );
  assert.equal(await antigravityHead(claude, ctx.signal), null);
  await assert.rejects(read(claude), /Expected an Antigravity transcript step/);

  assert.deepEqual(
    antigravityRoots(),
    ['antigravity', 'antigravity-cli', 'antigravity-ide'].map((app) =>
      join(homedir(), '.gemini', app, 'brain'),
    ),
  );
  assert.equal(traceName(session), PARENT, 'transcripts share a file name; files take the ID');
  assert.equal(traceName(claude), 'claude');
});

test('a copy of a transcript keeps the conversation it names as its original', async (t) => {
  const { root, session, workspace } = await home(t);
  const copy = join(root, 'analysis', 'source.jsonl');
  await mkdir(join(root, 'analysis'));
  await copyFile(session, copy);
  await writeFile(originFile(copy), JSON.stringify({ source: session }));
  const { events, directory } = await read(copy);
  assert.equal(directory, workspace);
  assert.equal(events[0]!.sessionId, 'antigravity:' + PARENT);
});

test('the session library imports an Antigravity transcript by detection', async (t) => {
  const { root, session } = await home(t);
  const library = await SessionLibrary.open({ workDirectory: join(root, 'work'), onChange() {} });
  t.after(() => library.close());
  const entry = await library.import(session);
  assert.equal(entry.format, 'antigravity');
  assert.equal(entry.title, 'Parser fix');
  assert.equal(entry.request, 'Fix the parser');
  assert.equal(entry.conversion?.sessions, 1);
  assert.equal(entry.conversion?.userMessages, 2);
  assert.equal(entry.conversion?.actions, 11);

  const store = new LocalArtifactStore(join(root, 'store'));
  t.after(() => store.close());
  const update = await updateTrajectory('antigravity', session, ctx, store);
  assert.equal(update.sessions[0]!.actions.length, 11);
});
