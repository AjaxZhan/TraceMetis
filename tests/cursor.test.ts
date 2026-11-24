import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { DiscoveredTrace, RunContext, TraceEvent } from '@tracemetis/core';
import { LocalArtifactStore } from '@tracemetis/local-store';
import {
  claudeHead,
  codexHead,
  cursorHead,
  cursorIncidental,
  cursorSource,
  documentFacts,
  groupActions,
  updateTrajectory,
} from '@tracemetis/trajectory';
import { syncSnapshot } from '../packages/cli/dist/analysis.js';

const ctx: RunContext = {
  signal: new AbortController().signal,
  runId: 'test',
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
const user = (text: string) => ({ role: 'user', message: { content: [{ type: 'text', text }] } });
const assistant = (...content: unknown[]) => ({ role: 'assistant', message: { content } });
const say = (text: string) => ({ type: 'text', text });
const tool = (name: string, input: unknown) => ({ type: 'tool_use', name, input });
const ended = { type: 'turn_ended', status: 'success' };
const stamp = (time: string) => `<timestamp>Tuesday, Nov 17, 2026, ${time} (UTC+8)</timestamp>`;
const query = (time: string, text: string) =>
  `${stamp(time)}\n<user_query>\n${text}\n</user_query>`;

const PARENT = 'f410e89a-0000-4000-8000-000000000001';
const CHILD = 'be1066ff-0000-4000-8000-000000000002';
const conversation = [
  user(query('5:25 PM', 'Fix the parser')),
  assistant(
    say('Looking at the parser first.'),
    tool('Read', { path: '{W}/src/parse.ts' }),
    tool('Grep', { pattern: 'parse\\(', path: '{W}/src' }),
  ),
  assistant(tool('StrReplace', { path: '{W}/src/parse.ts', old_string: 'a', new_string: 'b' })),
  assistant(
    tool('Write', { path: '{W}/docs/NOTES.md', contents: '# Notes\n\n## Parser\n' }),
    tool('Shell', { command: 'npm test', description: 'Run the tests' }),
  ),
  ended,
  user('<available_subagent_types>\nharness context\n</available_subagent_types>'),
  user(stamp('5:40 PM')),
  user(query('5:41 PM', 'Now the docs')),
  assistant(
    tool('CallDynamicTool', {
      namespace: 'cursor-ide-browser',
      toolName: 'browser_navigate',
      mcpDetails: { description: 'Open the docs page' },
    }),
  ),
  ended,
];

/** A Cursor home with one conversation and a side chat, for a workspace whose name needs encoding. */
async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cursor-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work', 'my_project.v2');
  await mkdir(join(workspace, 'src'), { recursive: true });
  const project = workspace.slice(1).replace(/[^A-Za-z0-9]/g, '-');
  const transcripts = join(root, 'projects', project, 'agent-transcripts');
  const parent = join(transcripts, PARENT, PARENT + '.jsonl');
  const child = join(transcripts, PARENT, 'subagents', CHILD + '.jsonl');
  await mkdir(join(transcripts, PARENT, 'subagents'), { recursive: true });
  const rows = (list: unknown[]) => jsonl(list).replaceAll('{W}', workspace);
  await writeFile(parent, rows(conversation));
  await writeFile(
    child,
    rows([
      ...conversation.slice(0, 5),
      user(`${stamp('5:30 PM')}\n<side_chat_boundary>\nSide chat boundary.\n</side_chat_boundary>`),
      user(
        `</system_reminder>\n${query('5:30 PM', '```chat_selection\nselected_text:\nparse\n```\nWhy does parse fail on empty input?')}`,
      ),
      assistant(say('Because the guard is missing.')),
      ended,
    ]),
  );
  return { root, workspace, parent, child };
}

async function read(path: string, cursor?: string) {
  const events: TraceEvent[] = [];
  let next: string | undefined;
  let directory: string | undefined;
  for await (const batch of cursorSource.read(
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

test('Cursor transcripts become requests, replies and labeled tool calls', async (t) => {
  const { workspace, parent } = await home(t);
  const { events, directory } = await read(parent);
  assert.equal(directory, workspace, 'the workspace is found from the project folder name');
  assert.deepEqual(new Set(events.map((e) => e.sessionId)), new Set(['cursor:' + PARENT]));
  const users = events.filter((e) => e.kind === 'user-message');
  assert.deepEqual(
    users.map((e) => [e.text, e.timestamp]),
    [
      ['Fix the parser', '2026-11-17T09:25:00.000Z'],
      ['Now the docs', '2026-11-17T09:41:00.000Z'],
    ],
  );
  assert.equal(
    events.filter((e) => e.kind === 'unknown').length,
    2,
    'harness context is kept apart',
  );
  const turns = new Set(events.filter((e) => e.kind !== 'unknown').map((e) => e.turnId));
  assert.equal(turns.size, 2);

  const actions = groupActions(events);
  assert.deepEqual(
    actions.map((a) => a.description),
    [
      'Fix the parser',
      'Looking at the parser first.',
      'Read: src/parse.ts',
      `Grep: parse\\( in ${workspace}/src`,
      'StrReplace: src/parse.ts',
      'Write: docs/NOTES.md',
      'Shell: Run the tests',
      'Now the docs',
      'CallDynamicTool: cursor-ide-browser browser_navigate: Open the docs page',
    ],
  );
  assert.equal(actions[0]!.startedAt, '2026-11-17T09:25:00.000Z');
  // The agent's records inherit the time of the user message before them.
  assert.equal(actions[2]!.startedAt, '2026-11-17T09:25:00.000Z');
  assert.equal(actions[8]!.startedAt, '2026-11-17T09:41:00.000Z');

  const { facts } = documentFacts(events, actions, workspace);
  assert.deepEqual(facts[2]!.reads, ['src/parse.ts']);
  assert.deepEqual(facts[4]!.writes, ['src/parse.ts']);
  assert.deepEqual(facts[5]!.writes, ['docs/NOTES.md']);
  assert.ok(facts[5]!.outlines.some((o) => o.includes('Parser')));
});

test('a side chat leaves out the copy of its parent and links to it', async (t) => {
  const { child, workspace } = await home(t);
  const { events } = await read(child);
  assert.deepEqual(
    events.map((e) => [e.kind, e.text]),
    [
      [
        'unknown',
        `${stamp('5:30 PM')}\n<side_chat_boundary>\nSide chat boundary.\n</side_chat_boundary>`,
      ],
      [
        'user-message',
        '```chat_selection\nselected_text:\nparse\n```\nWhy does parse fail on empty input?',
      ],
      ['assistant-message', 'Because the guard is missing.'],
    ],
  );
  assert.equal(events[0]!.sessionId, 'cursor:' + CHILD);
  const head = await cursorHead(child, ctx.signal);
  assert.deepEqual(head, {
    sessionId: CHILD,
    directory: workspace,
    parentSession: PARENT,
    startedAt: '2026-11-17T09:30:00.000Z',
    title: 'Why does parse fail on empty input?',
  });
});

test('discovery lists conversations and side chats; each format claims only its own logs', async (t) => {
  const { root, parent, child, workspace } = await home(t);
  const found: DiscoveredTrace[] = [];
  for await (const trace of cursorSource.discover!(
    { roots: [pathToFileURL(join(root, 'projects')).href] },
    ctx,
  ))
    found.push(trace);
  assert.deepEqual(
    found.map((f) => [f.source.uri, f.title, f.directory, f.parentSession]).sort(),
    [
      [pathToFileURL(parent).href, 'Fix the parser', workspace, undefined],
      [pathToFileURL(child).href, 'Why does parse fail on empty input?', workspace, PARENT],
    ].sort(),
  );
  assert.equal(await claudeHead(parent, ctx.signal), null);
  assert.equal(await codexHead(parent, ctx.signal), null);
  const claude = join(root, 'claude.jsonl');
  await writeFile(
    claude,
    jsonl([{ type: 'user', sessionId: 's', uuid: 'u', message: { content: 'hi' } }]),
  );
  assert.equal(await cursorHead(claude, ctx.signal), null);
  await assert.rejects(read(claude), /Expected a Cursor agent transcript/);
});

test('discovery titles conversations by the names the Cursor apps on this computer gave them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-names-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcripts = join(root, '.cursor', 'projects', 'work-app', 'agent-transcripts');
  const chats = {
    'aa000000-0000-4000-8000-000000000001': 'Please run the end-to-end tests',
    'aa000000-0000-4000-8000-000000000002': 'Fix the parser',
    'aa000000-0000-4000-8000-000000000003': 'Explain the cache',
    'aa000000-0000-4000-8000-000000000004': 'Tidy the docs',
  };
  const ids = Object.keys(chats);
  for (const [id, request] of Object.entries(chats)) {
    await mkdir(join(transcripts, id), { recursive: true });
    await writeFile(join(transcripts, id, id + '.jsonl'), jsonl([user(query('5:25 PM', request))]));
  }
  const state = join(root, '.config', 'Cursor', 'User', 'globalStorage');
  await mkdir(state, { recursive: true });
  const db = new DatabaseSync(join(state, 'state.vscdb'));
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  put.run('composerData:' + ids[0], JSON.stringify({ name: 'End-to-end testing command' }));
  put.run('composerData:' + ids[1], Buffer.from(JSON.stringify({ name: 'Parser fix' })));
  put.run('composerData:' + ids[2], JSON.stringify({ composerId: ids[2] }));
  put.run('composerData:' + ids[3], 'not json');
  db.close();
  // A second instance of the app keeps its own database; its chats are named there.
  const second = join(root, '.config', 'Cursor-Second', 'User', 'globalStorage');
  await mkdir(second, { recursive: true });
  await mkdir(join(root, '.config', 'Cursor-Second-Backups'));
  const other = new DatabaseSync(join(second, 'state.vscdb'));
  other.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  const add = other.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  add.run('composerData:' + ids[0], JSON.stringify({ name: 'Not the first app' }));
  add.run('composerData:' + ids[2], JSON.stringify({ name: 'Cache explained' }));
  other.close();

  const found: DiscoveredTrace[] = [];
  for await (const trace of cursorSource.discover!(
    { roots: [pathToFileURL(join(root, '.cursor', 'projects')).href] },
    ctx,
  ))
    found.push(trace);
  assert.deepEqual(
    found.map((f) => [f.title, f.request]),
    [
      ['End-to-end testing command', 'Please run the end-to-end tests'],
      ['Parser fix', 'Fix the parser'],
      ['Cache explained', 'Explain the cache'],
      ['Tidy the docs', undefined],
    ],
  );
});

test('reads continue after appends, and an analysis copy keeps the identity of its original', async (t) => {
  const { parent, workspace, root } = await home(t);
  const first = await read(parent);
  await appendFile(parent, jsonl([user(query('6:02 PM', 'One more thing')), ended]));
  const more = await read(parent, first.cursor);
  assert.deepEqual(
    more.events.map((e) => e.text),
    ['One more thing'],
  );

  const copy = join(root, 'analysis', 'inputs', 'session.jsonl');
  await syncSnapshot(parent, copy);
  assert.deepEqual(JSON.parse(await readFile(copy + '.origin.json', 'utf8')), { source: parent });
  const copied = await read(copy);
  assert.equal(copied.directory, workspace);
  assert.deepEqual(
    copied.events.map((e) => e.id),
    [...first.events, ...more.events].map((e) => e.id),
  );
});

test('an analysis copy follows a transcript Cursor rewrote, but not a changed history', async (t) => {
  const { parent, root } = await home(t);
  const context = user('<available_subagent_types>\nharness context\n</available_subagent_types>');
  const reply = assistant(say('Fixed.'));
  await writeFile(
    parent,
    jsonl([user(query('5:25 PM', 'Fix the parser')), reply, reply, context, ended]),
  );
  const copy = join(root, 'analysis', 'inputs', 'session.jsonl');
  await syncSnapshot(parent, copy, cursorIncidental);
  const kept = await readFile(copy);
  const first = await read(copy);

  // Cursor collapses the repeated reply and moves the context and the turn end to the newest turn.
  await writeFile(
    parent,
    jsonl([
      user(query('5:25 PM', 'Fix the parser')),
      reply,
      user(query('6:02 PM', 'Now the docs')),
      context,
      assistant(say('Done.')),
      ended,
    ]),
  );
  await assert.rejects(syncSnapshot(parent, copy), /changed, not only extended/);
  assert.equal(await syncSnapshot(parent, copy, cursorIncidental), true);
  assert.ok((await readFile(copy)).subarray(0, kept.length).equals(kept), 'the copy only grows');
  const more = await read(copy, first.cursor);
  assert.deepEqual(
    more.events.map((e) => [e.kind, e.text]),
    [
      ['user-message', 'Now the docs'],
      ['unknown', '<available_subagent_types>\nharness context\n</available_subagent_types>'],
      ['assistant-message', 'Done.'],
    ],
  );
  assert.equal(await syncSnapshot(parent, copy, cursorIncidental), false);

  await writeFile(parent, (await readFile(parent, 'utf8')).replace('Fixed.', 'Broke it.'));
  await assert.rejects(syncSnapshot(parent, copy, cursorIncidental), /changed, not only extended/);
});

test('an analysis copy follows a history changed past what the analysis read, in place', async (t) => {
  const { parent, root } = await home(t);
  const first = [user(query('5:25 PM', 'Fix the parser')), assistant(say('Fixed.')), ended];
  const undone = [user(query('5:30 PM', 'Swap the icon')), assistant(say('Swapped.')), ended];
  const later = [user(query('5:35 PM', 'Commit it')), assistant(say('Nothing to commit.')), ended];
  await writeFile(parent, jsonl(first));
  const copy = join(root, 'analysis', 'inputs', 'session.jsonl');
  await syncSnapshot(parent, copy, cursorIncidental);
  const { cursor } = await read(copy);
  const offset = (JSON.parse(cursor) as { offset: number }).offset;
  await appendFile(parent, jsonl([...undone, ...later]));
  await syncSnapshot(parent, copy, cursorIncidental);
  const kept = await readFile(copy);
  const { ino } = await stat(copy);

  // Restoring the checkpoint before "Swap the icon" drops that turn from the transcript.
  await writeFile(parent, jsonl([...first, ...later]));
  await assert.rejects(syncSnapshot(parent, copy, cursorIncidental), /changed, not only extended/);
  await assert.rejects(
    syncSnapshot(parent, copy, cursorIncidental, kept.length),
    /changed, not only extended/,
  );
  assert.equal(await syncSnapshot(parent, copy, cursorIncidental, offset), true);
  assert.equal((await stat(copy)).ino, ino);
  assert.equal(await readFile(copy, 'utf8'), await readFile(parent, 'utf8'));
  assert.deepEqual(
    (await read(copy, cursor)).events.map((e) => [e.kind, e.text]),
    [
      ['user-message', 'Commit it'],
      ['assistant-message', 'Nothing to commit.'],
    ],
  );
  assert.equal(await syncSnapshot(parent, copy, cursorIncidental, offset), false);
});

test('a converted transcript that was rewritten in place is converted afresh', async (t) => {
  const { parent, root, workspace } = await home(t);
  const store = new LocalArtifactStore(join(root, 'store'));
  t.after(() => store.close());
  const first = await updateTrajectory('cursor', parent, ctx, store);
  await writeFile(
    parent,
    jsonl(conversation.filter((row) => row !== ended)).replaceAll('{W}', workspace),
  );
  const again = await updateTrajectory('cursor', parent, ctx, store);
  assert.equal(again.checkpoint?.revision, first.checkpoint!.revision + 1);
  assert.deepEqual(
    again.sessions[0]!.actions.map((a) => a.description),
    first.sessions[0]!.actions.map((a) => a.description),
  );
});
