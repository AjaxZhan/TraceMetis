import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { DiscoveredTrace, RunContext, TraceEvent } from '@tracemetis/core';
import { LocalArtifactStore } from '@tracemetis/local-store';
import {
  claudeCodeSource,
  claudeHead,
  codexHead,
  cursorHead,
  documentFacts,
  groupActions,
  updateTrajectory,
  workbuddyHead,
  workbuddyRoots,
  workbuddySource,
} from '@tracemetis/trajectory';
import { SessionLibrary } from '../packages/cli/dist/library.js';

const ctx: RunContext = {
  signal: new AbortController().signal,
  runId: 'test',
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');
const at = (minute: number) => Date.UTC(2026, 10, 18, 2, minute);
const iso = (minute: number) => new Date(at(minute)).toISOString();

const SESSION = '88de67f7-0000-4000-8000-000000000001';
const CHILD = '10e54504-0000-4000-8000-000000000002';
const row = (fields: Record<string, unknown>) => ({ sessionId: SESSION, cwd: '{W}', ...fields });
const reminder =
  '<system-reminder data-role="user-context">\n<user_info>\nWorkspace Folder: {W}\n</user_info>\n</system-reminder>\n\n';
const request = (id: string, minute: number, text: string, data = {}) =>
  row({
    id,
    timestamp: at(minute),
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `${reminder}<user_query>${text}</user_query>` }],
    providerData: { agent: 'cli', ...data },
  });
const notice = (id: string, minute: number, text: string, data: object) =>
  row({
    id,
    timestamp: at(minute),
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
    providerData: { agent: 'cli', ...data },
  });
const reply = (id: string, minute: number, text: string, turn: string) =>
  row({
    id,
    timestamp: at(minute),
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ providerData: { annotations: [] }, type: 'output_text', text }],
    providerData: { model: 'claude-opus-5', conversationRequestId: turn },
  });
const think = (id: string, minute: number, text: string, turn: string) =>
  row({
    id,
    timestamp: at(minute),
    type: 'reasoning',
    content: [],
    rawContent: [{ type: 'reasoning_text', text }],
    providerData: { conversationRequestId: turn },
  });
const call = (
  id: string,
  callId: string,
  minute: number,
  name: string,
  args: object,
  turn: string,
) =>
  row({
    id,
    timestamp: at(minute),
    type: 'function_call',
    callId,
    name,
    arguments: JSON.stringify(args),
    providerData: { conversationRequestId: turn },
  });
const result = (
  id: string,
  callId: string,
  minute: number,
  name: string,
  text: string,
  turn: string,
  toolResult: object = {},
) =>
  row({
    id,
    timestamp: at(minute),
    type: 'function_call_result',
    name,
    callId,
    status: 'completed',
    output: { type: 'text', text },
    providerData: { conversationRequestId: turn, toolResult: { content: text, ...toolResult } },
  });

const conversation = [
  { type: 'session-meta', id: 'm1', sessionId: SESSION, timestamp: at(1), meta: {} },
  // Older logs leave the request ID off the user message.
  request('u1', 0, 'Fix the parser'),
  {
    type: 'file-history-snapshot',
    id: 'f1',
    timestamp: at(0),
    isSnapshotUpdate: false,
    snapshot: { messageId: 'u1', trackedFileBackups: {} },
    cwd: '{W}',
  },
  row({ type: 'ai-title', id: 't1', timestamp: at(0), aiTitle: 'Parser fix' }),
  think('r1', 1, 'Read the parser first.', 'req-1'),
  reply('a1', 1, 'Looking at the parser first.', 'req-1'),
  call('a1', 'call-read', 1, 'Read', { file_path: '{W}/src/parse.ts' }, 'req-1'),
  call('a1', 'call-grep', 1, 'Grep', { pattern: 'parse\\(', path: '{W}/src' }, 'req-1'),
  result('o1', 'call-read', 2, 'Read', 'export function parse() {}', 'req-1'),
  result('o2', 'call-grep', 2, 'Grep', 'src/parse.ts:1', 'req-1'),
  call(
    'a2',
    'call-edit',
    3,
    'Edit',
    { file_path: '{W}/src/parse.ts', old_string: 'a', new_string: 'b' },
    'req-1',
  ),
  result('o3', 'call-edit', 3, 'Edit', 'ok', 'req-1'),
  call(
    'a3',
    'call-test',
    4,
    'Bash',
    { command: 'npm test', description: 'Run the tests' },
    'req-1',
  ),
  result('o4', 'call-test', 5, 'Bash', 'Stdout: 1 failing', 'req-1', {
    rawResponse: { exitCode: 1 },
  }),
  notice('n1', 6, '<task-notification>\n<task-id>x</task-id>\n</task-notification>', {
    isMeta: true,
    conversationRequestId: 'req-2',
  }),
  notice('s1', 7, '<cb_summary>\nSummary of the conversation so far.\n</cb_summary>', {
    isSummary: true,
    isCompactInternal: true,
  }),
  request('u2', 8, 'Now the docs', { conversationRequestId: 'req-3' }),
  call('a4', 'call-doc', 9, 'DeferExecuteTool', { toolName: 'mcp__wiki__getDocument' }, 'req-3'),
  result('o5', 'call-doc', 9, 'DeferExecuteTool', 'Error: not found', 'req-3', {
    error: 'not found',
  }),
  reply('a5', 10, 'The page does not exist.', 'req-3'),
  { type: 'resend-fork-notice', id: 'k1', editedUserItemId: 'u2', timestamp: at(11), cwd: '{W}' },
];

/** A WorkBuddy home with one conversation and the log of a subagent it started. */
async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work', 'parser');
  const project = join(root, 'projects', workspace.slice(1).replace(/[^A-Za-z0-9]/g, '-'));
  const session = join(project, SESSION + '.jsonl');
  const child = join(project, SESSION, 'subagents', 'agent-1ede154d.jsonl');
  await mkdir(join(project, SESSION, 'subagents'), { recursive: true });
  await writeFile(session, jsonl(conversation).replaceAll('{W}', workspace));
  await writeFile(
    child,
    jsonl([
      {
        id: 'c1',
        timestamp: at(2),
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Explore the parser module read-only.' }],
        providerData: { agent: 'Explore' },
        sessionId: CHILD,
        cwd: workspace,
      },
    ]),
  );
  return { root, workspace, session, child };
}

async function read(path: string, cursor?: string) {
  const events: TraceEvent[] = [];
  let next: string | undefined;
  let directory: string | undefined;
  for await (const batch of workbuddySource.read(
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

test('WorkBuddy logs become requests, replies, reasoning and labeled tool calls', async (t) => {
  const { workspace, session } = await home(t);
  const { events, directory } = await read(session);
  assert.equal(directory, workspace);
  assert.deepEqual(new Set(events.map((e) => e.sessionId)), new Set(['workbuddy:' + SESSION]));
  assert.deepEqual(
    events.filter((e) => e.kind === 'user-message').map((e) => [e.text, e.timestamp]),
    [
      ['Fix the parser', iso(0)],
      ['Now the docs', iso(8)],
    ],
    'the request is read from <user_query>, without the reminders around it',
  );
  assert.deepEqual(
    events
      .filter((e) => e.kind === 'unknown')
      .map((e) => e.text ?? (e.payload as { type: string }).type),
    [
      '<task-notification>\n<task-id>x</task-id>\n</task-notification>',
      '<cb_summary>\nSummary of the conversation so far.\n</cb_summary>',
      'resend-fork-notice',
    ],
    'notices and compaction summaries are kept apart from requests',
  );
  assert.equal(events.find((e) => e.kind === 'reasoning')?.text, 'Read the parser first.');
  for (const e of events.filter((e) => e.kind === 'tool-result'))
    assert.equal(
      e.turnId,
      events.find((c) => c.kind === 'tool-call' && c.toolCallId === e.toolCallId)?.turnId,
    );
  const second = events.filter((e) => e.timestamp! >= iso(8) && e.kind !== 'unknown');
  assert.deepEqual(new Set(second.map((e) => e.turnId)), new Set(['req-3']));

  const actions = groupActions(events);
  assert.deepEqual(
    actions.map((a) => a.description),
    [
      'Fix the parser',
      'Looking at the parser first.',
      `Read: ${workspace}/src/parse.ts`,
      `Grep: parse\\( in ${workspace}/src`,
      `Edit: ${workspace}/src/parse.ts`,
      'Bash: Run the tests [1 failed]',
      'Now the docs',
      'DeferExecuteTool: mcp__wiki__getDocument [1 failed]',
      'The page does not exist.',
    ],
  );
  assert.equal(actions[0]!.startedAt, iso(0));
  const { facts } = documentFacts(events, actions, workspace);
  assert.deepEqual(facts[2]!.reads, ['src/parse.ts']);
  assert.deepEqual(facts[4]!.writes, ['src/parse.ts']);
});

test('discovery lists conversations without their subagent logs; each format claims only its own', async (t) => {
  const { root, session, child, workspace } = await home(t);
  const found: DiscoveredTrace[] = [];
  for await (const trace of workbuddySource.discover!(
    { roots: [pathToFileURL(join(root, 'projects')).href] },
    ctx,
  ))
    found.push(trace);
  assert.deepEqual(
    found.map((f) => [f.source.uri, f.title, f.request, f.directory, f.startedAt]),
    [[pathToFileURL(session).href, 'Parser fix', 'Fix the parser', workspace, iso(0)]],
    'the generated title names the conversation; its first request stays beside it',
  );
  assert.deepEqual(await workbuddyHead(child, ctx.signal), {
    sessionId: CHILD,
    directory: workspace,
    startedAt: iso(2),
    title: 'Explore the parser module read-only.',
  });
  assert.equal(await claudeHead(session, ctx.signal), null);
  assert.equal(await codexHead(session, ctx.signal), null);
  assert.equal(await cursorHead(session, ctx.signal), null);
  const asClaude = claudeCodeSource.read(
    { uri: pathToFileURL(session).href, locator: 'file' },
    ctx,
  );
  await assert.rejects(asClaude[Symbol.asyncIterator]().next(), /found a WorkBuddy record/);
  const claude = join(root, 'claude.jsonl');
  await writeFile(
    claude,
    jsonl([{ type: 'user', sessionId: 's', uuid: 'u', message: { content: 'hi' } }]),
  );
  assert.equal(await workbuddyHead(claude, ctx.signal), null);
  await assert.rejects(read(claude), /Expected a WorkBuddy session log/);

  const before = process.env.WORKBUDDY_CONFIG_DIR;
  process.env.WORKBUDDY_CONFIG_DIR = join(root, 'instance');
  try {
    assert.deepEqual(workbuddyRoots(), [join(root, 'instance', 'projects')]);
  } finally {
    if (before === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = before;
  }
});

test('the session library imports a WorkBuddy log by detection and converts its appends', async (t) => {
  const { root, session } = await home(t);
  const library = await SessionLibrary.open({ workDirectory: join(root, 'work'), onChange() {} });
  t.after(() => library.close());
  const entry = await library.import(session);
  assert.equal(entry.format, 'workbuddy');
  assert.equal(entry.title, 'Parser fix');
  assert.equal(entry.request, 'Fix the parser');
  assert.equal(entry.conversion?.sessions, 1);
  assert.equal(entry.conversion?.userMessages, 2);
  assert.equal(entry.conversion?.actions, 9);

  const first = await read(session);
  await appendFile(
    session,
    jsonl([request('u3', 12, 'One more thing', { conversationRequestId: 'req-4' })]),
  );
  const more = await read(session, first.cursor);
  assert.deepEqual(
    more.events.map((e) => [e.kind, e.text, e.turnId]),
    [['user-message', 'One more thing', 'req-4']],
  );
  const refreshed = await library.refresh(entry.id);
  assert.equal(refreshed.conversion?.userMessages, 3);

  const store = new LocalArtifactStore(join(root, 'store'));
  t.after(() => store.close());
  const update = await updateTrajectory('workbuddy', session, ctx, store);
  assert.equal(update.sessions.length, 1);
  assert.equal(update.sessions[0]!.actions.length, 10);
});
