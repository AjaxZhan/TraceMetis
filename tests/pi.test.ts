import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { DiscoveredTrace, RunContext, TraceEvent } from '@tracemetis/core';
import {
  antigravityHead,
  claudeHead,
  codexHead,
  cursorHead,
  documentFacts,
  groupActions,
  piHead,
  piRoots,
  piSource,
  workbuddyHead,
} from '@tracemetis/trajectory';
import { SessionLibrary } from '../packages/cli/dist/library.js';

const ctx: RunContext = {
  signal: new AbortController().signal,
  runId: 'test',
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
const iso = (second: number) => new Date(Date.UTC(2026, 10, 26, 3, 0, second)).toISOString();

const SESSION = '019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b';
let entries = 0;
const entry = (type: string, second: number, fields: Record<string, unknown>) => ({
  type,
  id: (++entries).toString(16).padStart(8, '0'),
  parentId: entries > 1 ? (entries - 1).toString(16).padStart(8, '0') : null,
  timestamp: iso(second),
  ...fields,
});
const message = (second: number, value: Record<string, unknown>) =>
  entry('message', second, { message: { timestamp: Date.parse(iso(second)), ...value } });
const assistant = (second: number, content: unknown[], fields: Record<string, unknown> = {}) =>
  message(second, {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
    stopReason: 'toolUse',
    ...fields,
  });
const result = (second: number, id: string, name: string, text: string, isError = false) =>
  message(second, {
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: [{ type: 'text', text }],
    isError,
  });

function session(workspace: string) {
  entries = 0;
  const file = join(workspace, 'src', 'parse.ts');
  return [
    { type: 'session', version: 3, id: SESSION, timestamp: iso(0), cwd: workspace },
    message(0, { role: 'system', content: '', sections: { preamble: 'You are Pi.' } }),
    entry('model_change', 0, { provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
    message(1, {
      role: 'user',
      content: [
        { type: 'text', text: 'Fix the parser' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    }),
    assistant(2, [
      { type: 'thinking', thinking: 'Read the parser first.' },
      { type: 'text', text: 'Looking at the parser.' },
      { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: file } },
      { type: 'toolCall', id: 'call_2', name: 'bash', arguments: { command: 'npm test' } },
    ]),
    result(
      3,
      'call_1',
      'read',
      'export function parse() {\n}\n\n[Showing lines 1-2 of 2. Use offset=3 to continue.]',
    ),
    result(3, 'call_2', 'bash', '1 failing\n\nCommand exited with code 1', true),
    assistant(4, [
      {
        type: 'toolCall',
        id: 'call_3',
        name: 'edit',
        arguments: { path: file, edits: [{ oldText: 'parse()', newText: 'parse(text)' }] },
      },
      {
        type: 'toolCall',
        id: 'call_4',
        name: 'grep',
        arguments: { pattern: 'parse', path: join(workspace, 'src') },
      },
    ]),
    result(5, 'call_3', 'edit', `Successfully replaced 1 block(s) in ${file}.`),
    result(5, 'call_4', 'grep', 'src/parse.ts:1: export function parse(text) {'),
    assistant(6, [{ type: 'text', text: 'Done.' }], { stopReason: 'stop' }),
    entry('session_info', 7, { name: 'Parser fix' }),
    message(8, {
      role: 'bashExecution',
      command: 'git diff --stat',
      output: ' src/parse.ts | 2 +-',
      exitCode: 0,
      cancelled: false,
      truncated: false,
    }),
    entry('compaction', 9, {
      summary: 'Fixed the parser.',
      firstKeptEntryId: '00000004',
      tokensBefore: 5000,
    }),
    message(10, { role: 'user', content: 'Also write the notes' }),
    assistant(11, [
      {
        type: 'toolCall',
        id: 'call_5',
        name: 'write',
        arguments: { path: join(workspace, 'NOTES.md'), content: '# Notes\n' },
      },
    ]),
    result(12, 'call_5', 'write', 'Successfully wrote to NOTES.md'),
    assistant(13, [], { stopReason: 'error', errorMessage: 'overloaded_error' }),
  ];
}

/** A Pi agent folder with one project's session. */
async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pi-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work', 'parser');
  const sessions = join(root, 'agent', 'sessions');
  const project = join(sessions, '--' + workspace.slice(1).replace(/[/\\:]/g, '-') + '--');
  await mkdir(project, { recursive: true });
  const file = join(project, '2026-11-26T03-00-00-000Z_' + SESSION + '.jsonl');
  await writeFile(file, jsonl(session(workspace)));
  return { root, workspace, sessions, file };
}

async function read(path: string, cursor?: string) {
  const events: TraceEvent[] = [];
  let next: string | undefined;
  let directory: string | undefined;
  for await (const batch of piSource.read(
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

test('Pi sessions become requests, replies, reasoning and paired tool calls', async (t) => {
  const { workspace, file } = await home(t);
  const { events, directory } = await read(file);
  assert.equal(directory, workspace, 'the working directory comes from the session header');
  assert.deepEqual(new Set(events.map((e) => e.sessionId)), new Set(['pi:' + SESSION]));
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
  assert.deepEqual(
    events.filter((e) => e.kind === 'user-message').map((e) => [e.text, e.turnId, e.timestamp]),
    [
      ['Fix the parser', 'message:00000003', iso(1)],
      ['Also write the notes', 'message:0000000e', iso(10)],
    ],
  );
  const image = events.find((e) => JSON.stringify(e.payload ?? '').includes('image/png'));
  assert.ok(image && !JSON.stringify(image.payload).includes('iVBOR'), 'image bytes are dropped');
  assert.equal(events.find((e) => e.kind === 'reasoning')?.text, 'Read the parser first.');
  assert.deepEqual(
    events.filter((e) => e.kind === 'unknown' && e.text).map((e) => e.text),
    ['Fixed the parser.', 'overloaded_error'],
    'compaction summaries and failed replies are kept apart from requests',
  );

  const actions = groupActions(events);
  assert.deepEqual(
    actions.map((a) => a.description),
    [
      'Fix the parser',
      'Looking at the parser.',
      'read: src/parse.ts',
      'bash: npm test [1 failed]',
      'edit: src/parse.ts',
      'grep: parse in src',
      'Done.',
      'bash: git diff --stat',
      'Also write the notes',
      'write: NOTES.md',
    ],
  );

  const { facts, documents } = documentFacts(events, actions, workspace);
  assert.deepEqual(facts[2]!.reads, ['src/parse.ts']);
  assert.equal(
    documents[0]!.content,
    'export function parse() {\n}',
    'the note on where to continue is dropped',
  );
  assert.deepEqual(facts[4]!.writes, ['src/parse.ts']);
  assert.equal(documents.find((d) => d.action === 5)?.content, 'export function parse(text) {\n}');
  assert.deepEqual(facts[9]!.writes, ['NOTES.md']);
});

test('a resumed Pi read continues where the last one ended', async (t) => {
  const { file } = await home(t);
  const whole = await read(file);
  const lines = jsonl(session(whole.directory!)).split('\n');
  for (const cut of [1, 6, lines.length - 3]) {
    await writeFile(file, lines.slice(0, cut).join('\n') + '\n');
    const first = await read(file);
    await writeFile(file, lines.join('\n'));
    const rest = await read(file, first.cursor);
    assert.deepEqual([...first.events, ...rest.events], whole.events, `cut after ${cut} entries`);
  }
  await appendFile(file, jsonl([message(14, { role: 'user', content: 'One more thing' })]));
  const more = await read(file, whole.cursor);
  assert.deepEqual(
    more.events.map((e) => [e.kind, e.text, e.turnId]),
    [['user-message', 'One more thing', more.events[0]!.turnId]],
  );
  assert.ok(more.events[0]!.turnId?.startsWith('message:'));
});

test('discovery lists Pi sessions by their names; each format claims only its own', async (t) => {
  const { root, sessions, file, workspace } = await home(t);
  const found: DiscoveredTrace[] = [];
  for await (const trace of piSource.discover!({ roots: [pathToFileURL(sessions).href] }, ctx))
    found.push(trace);
  assert.deepEqual(
    found.map((f) => [f.source.uri, f.title, f.request, f.directory, f.startedAt, f.parentSession]),
    [[pathToFileURL(file).href, 'Parser fix', 'Fix the parser', workspace, iso(0), undefined]],
  );
  for (const head of [claudeHead, codexHead, cursorHead, workbuddyHead, antigravityHead])
    assert.equal(await head(file, ctx.signal), null, head.name);

  const claude = join(root, 'claude.jsonl');
  await writeFile(
    claude,
    jsonl([{ type: 'user', sessionId: 's', uuid: 'u', message: { content: 'hi' } }]),
  );
  assert.equal(await piHead(claude, ctx.signal), null);
  await assert.rejects(read(claude), /no session header/);
  const workbuddy = join(root, 'workbuddy.jsonl');
  await writeFile(
    workbuddy,
    jsonl([{ type: 'message', sessionId: 's', id: 'm', role: 'user', content: 'hi' }]),
  );
  assert.equal(await piHead(workbuddy, ctx.signal), null);
});

test('Pi roots follow the session and agent folder overrides', (t) => {
  const saved = {
    agent: process.env.PI_CODING_AGENT_DIR,
    sessions: process.env.PI_CODING_AGENT_SESSION_DIR,
  };
  t.after(() => {
    for (const [key, value] of [
      ['PI_CODING_AGENT_DIR', saved.agent],
      ['PI_CODING_AGENT_SESSION_DIR', saved.sessions],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  assert.deepEqual(piRoots(), [join(homedir(), '.pi', 'agent', 'sessions')]);
  process.env.PI_CODING_AGENT_DIR = '~/pi-agent';
  assert.deepEqual(piRoots(), [join(homedir(), 'pi-agent', 'sessions')]);
  process.env.PI_CODING_AGENT_SESSION_DIR = '/var/pi-sessions';
  assert.deepEqual(piRoots(), ['/var/pi-sessions']);
});

test('the session library imports a Pi session by detection', async (t) => {
  const { root, file } = await home(t);
  const library = await SessionLibrary.open({ workDirectory: join(root, 'work'), onChange() {} });
  t.after(() => library.close());
  const entry = await library.import(file);
  assert.equal(entry.format, 'pi');
  assert.equal(entry.title, 'Parser fix');
  assert.equal(entry.request, 'Fix the parser');
  assert.equal(entry.conversion?.sessions, 1);
  assert.equal(entry.conversion?.userMessages, 2);
  assert.equal(entry.conversion?.actions, 10);
});
