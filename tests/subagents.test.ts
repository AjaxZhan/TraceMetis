import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalArtifactStore } from '@tracemetis/local-store';
import {
  extractSubagents,
  parseSubagentOutput,
  parseTaskNotification,
  resolveSubagentLogs,
  updateTrajectory,
} from '@tracemetis/trajectory';
import {
  startWebServer,
  type ActionDetail,
  type AnalysisData,
  type AnalysisSummary,
  type SessionActions,
} from '@tracemetis/web';
import { convertTrajectory } from '../packages/cli/dist/trajectory.js';
import { Workbench } from '../packages/cli/dist/workbench.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tracemetis-subagents-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const jsonl = (rows: readonly unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

test('parseSubagentOutput strips harness trailer and extracts usage metadata', () => {
  const raw =
    '## Findings\n\nAll 4 evaluation tasks share `TaskConfig`.\n\n' +
    'agentId: a0069fcb574607273 (use SendMessage with to: "a0069fcb574607273" to continue)\n' +
    '<usage>total_tokens: 80431\ntool_uses: 30\nduration_ms: 59669</usage>';
  const parsed = parseSubagentOutput(raw);
  assert.equal(parsed.nativeAgentId, 'a0069fcb574607273');
  assert.equal(parsed.asyncLaunch, false);
  assert.equal(parsed.report, '## Findings\n\nAll 4 evaluation tasks share `TaskConfig`.');
  assert.deepEqual(parsed.usage, {
    totalTokens: 80431,
    toolUses: 30,
    durationMs: 59669,
  });

  const launched = parseSubagentOutput(
    'Async agent launched successfully.\nagentId: ab9911 (internal ID)',
  );
  assert.equal(launched.asyncLaunch, true);
  assert.equal(launched.nativeAgentId, 'ab9911');
  assert.equal(launched.report, undefined);
});

test('parseTaskNotification captures subagent completions and ignores background shell commands', () => {
  const shellNote = parseTaskNotification(
    '<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n' +
      '<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>',
  );
  assert.equal(shellNote, null);

  const agentNote = parseTaskNotification(
    '<task-notification>\n<task-id>a77c12</task-id>\n<tool-use-id>toolu_async_1</tool-use-id>\n' +
      '<status>completed</status>\n<summary>Agent "Audit auth" completed</summary>\n' +
      '<result>No auth bypass found in middleware.</result>\n' +
      '<usage><total_tokens>12400</total_tokens><tool_uses>8</tool_uses><duration_ms>9200</duration_ms></usage>\n' +
      '</task-notification>',
  );
  assert.ok(agentNote);
  assert.equal(agentNote.taskId, 'a77c12');
  assert.equal(agentNote.toolUseId, 'toolu_async_1');
  assert.equal(agentNote.result, 'No auth bypass found in middleware.');
  assert.deepEqual(agentNote.usage, { totalTokens: 12400, toolUses: 8, durationMs: 9200 });
});

test('Claude Code sync and async subagents extract cleanly and link to child logs on disk', async (t) => {
  const root = await tempDir(t);
  const sessionUuid = '11111111-2222-4333-8444-555555555555';
  const parentPath = join(root, `${sessionUuid}.jsonl`);
  const subDir = join(root, sessionUuid, 'subagents');
  await mkdir(subDir, { recursive: true });

  const syncChildPath = join(subDir, 'agent-sync01.jsonl');
  const asyncChildPath = join(subDir, 'agent-async02.jsonl');

  await writeFile(
    parentPath,
    jsonl([
      {
        type: 'user',
        sessionId: sessionUuid,
        uuid: 'u1',
        cwd: '/repo',
        timestamp: '2026-11-20T10:00:00.000Z',
        message: { role: 'user', content: 'Audit the parser and auth layers' },
      },
      {
        type: 'assistant',
        sessionId: sessionUuid,
        uuid: 'a1',
        timestamp: '2026-11-20T10:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_sync',
              name: 'Agent',
              input: {
                subagent_type: 'Explore',
                description: 'Inspect parser grammar',
                prompt: 'Read src/parser.ts and summarize token rules.',
              },
            },
            {
              type: 'tool_use',
              id: 'call_async',
              name: 'Agent',
              input: {
                subagent_type: 'general-purpose',
                description: 'Verify auth middleware',
                prompt: 'Check src/auth.ts for missing token checks.',
                run_in_background: true,
              },
            },
          ],
        },
      },
      {
        type: 'user',
        sessionId: sessionUuid,
        uuid: 'u2',
        timestamp: '2026-11-20T10:00:15.000Z',
        toolUseResult: {
          agentId: 'sync01',
          totalTokens: 15200,
          totalToolUseCount: 6,
          totalDurationMs: 12400,
        },
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_sync',
              content:
                'Parser uses Pratt precedence.\n\nagentId: sync01\n<usage>total_tokens: 15200\ntool_uses: 6\nduration_ms: 12400</usage>',
            },
          ],
        },
      },
      {
        type: 'user',
        sessionId: sessionUuid,
        uuid: 'u3',
        timestamp: '2026-11-20T10:00:16.000Z',
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'async02' },
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_async',
              content: 'Async agent launched successfully.\nagentId: async02',
            },
          ],
        },
      },
      {
        type: 'attachment',
        sessionId: sessionUuid,
        uuid: 'att1',
        timestamp: '2026-11-20T10:00:30.000Z',
        attachment: {
          type: 'queued_command',
          prompt:
            '<task-notification>\n<task-id>async02</task-id>\n<tool-use-id>call_async</tool-use-id>\n' +
            '<status>completed</status>\n<summary>Agent "Verify auth middleware" finished</summary>\n' +
            '<result>Auth middleware validates bearer tokens on all routes.</result>\n' +
            '<usage><total_tokens>21000</total_tokens><tool_uses>9</tool_uses><duration_ms>14000</duration_ms></usage>\n' +
            '</task-notification>',
        },
      },
    ]),
  );

  await writeFile(
    syncChildPath,
    jsonl([
      {
        type: 'user',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sync01',
        uuid: 'su1',
        message: { role: 'user', content: 'Read src/parser.ts and summarize token rules.' },
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sync01',
        uuid: 'sa1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Parser uses Pratt precedence.' }],
        },
      },
    ]),
  );

  await writeFile(
    asyncChildPath,
    jsonl([
      {
        type: 'user',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'async02',
        uuid: 'au1',
        message: { role: 'user', content: 'Check src/auth.ts for missing token checks.' },
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'async02',
        uuid: 'aa1',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Auth middleware validates bearer tokens on all routes.' },
          ],
        },
      },
    ]),
  );

  const store = new LocalArtifactStore(join(root, 'store'));
  t.after(() => store.close());
  const update = await updateTrajectory(
    'claude-code',
    parentPath,
    {
      runId: 'test-claude',
      signal: new AbortController().signal,
      budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
    },
    store,
  );
  const session = update.sessions[0]!;
  // Parallel Agent calls stay separate actions instead of folding into Agent ×2.
  const extracted = extractSubagents(session.actions, session.events);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0]!.agentType, 'Explore');
  assert.equal(extracted[0]!.description, 'Inspect parser grammar');
  assert.equal(extracted[0]!.report, 'Parser uses Pratt precedence.');
  assert.equal(extracted[0]!.usage?.toolUses, 6);

  assert.equal(extracted[1]!.agentType, 'general-purpose');
  assert.equal(extracted[1]!.description, 'Verify auth middleware');
  assert.equal(extracted[1]!.status, 'completed');
  assert.equal(extracted[1]!.report, 'Auth middleware validates bearer tokens on all routes.');
  assert.ok((extracted[1]!.reportActionIndex ?? 0) > extracted[1]!.actionIndex);

  const resolved = await resolveSubagentLogs('claude-code', parentPath, extracted);
  assert.equal(resolved[0]!.child?.path, syncChildPath);
  assert.equal(resolved[1]!.child?.path, asyncChildPath);
});

test('Cursor CallDynamicTool Task pairs with subagent transcript and ignores side chats', async (t) => {
  const root = await tempDir(t);
  const parentId = 'aa000000-0000-4000-8000-000000000010';
  const subId = 'bb000000-0000-4000-8000-000000000020';
  const sideId = 'cc000000-0000-4000-8000-000000000030';
  const parentDir = join(root, '.cursor', 'projects', 'demo', 'agent-transcripts', parentId);
  const subDir = join(parentDir, 'subagents');
  await mkdir(subDir, { recursive: true });

  const parentRows = [
    {
      role: 'user',
      message: {
        content: [{ type: 'text', text: '<user_query>\nMap the API routes\n</user_query>' }],
      },
    },
    {
      role: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'c_task_1',
            name: 'CallDynamicTool',
            input: {
              namespace: 'cursor',
              toolName: 'Task',
              arguments: JSON.stringify({
                subagent_type: 'explore',
                description: 'Find HTTP route handlers',
                prompt: 'Search plugins/web/src/server for all API routes and summarize them.',
              }),
            },
          },
        ],
      },
    },
  ];
  const parentPath = join(parentDir, `${parentId}.jsonl`);
  await writeFile(parentPath, jsonl(parentRows));

  // Side chat starts with a copy of parentRows, so sideChatStart > 0 and must NOT match as a subagent!
  await writeFile(
    join(subDir, `${sideId}.jsonl`),
    jsonl([
      ...parentRows,
      {
        role: 'user',
        message: {
          content: [{ type: 'text', text: '<user_query>\nSide question\n</user_query>' }],
        },
      },
      {
        role: 'assistant',
        message: { content: [{ type: 'text', text: 'Side answer.' }] },
      },
    ]),
  );

  // Real subagent starts directly with the delegated prompt.
  const subPath = join(subDir, `${subId}.jsonl`);
  await writeFile(
    subPath,
    jsonl([
      {
        role: 'user',
        message: {
          content: [
            {
              type: 'text',
              text: '<user_query>\nSearch plugins/web/src/server for all API routes and summarize them.\n</user_query>',
            },
          ],
        },
      },
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Found 18 routes in `plugins/web/src/server/server.ts`.' },
          ],
        },
      },
    ]),
  );

  const conv = await convertTrajectory('cursor', parentPath, join(root, 'work'));
  const session = conv.sessions[0]!;
  const extracted = extractSubagents(session.actions, session.events);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]!.agentType, 'explore');
  assert.equal(extracted[0]!.description, 'Find HTTP route handlers');

  const resolved = await resolveSubagentLogs('cursor', parentPath, extracted);
  assert.equal(resolved[0]!.child?.path, subPath);
  assert.equal(resolved[0]!.status, 'completed');
  assert.equal(resolved[0]!.report, 'Found 18 routes in `plugins/web/src/server/server.ts`.');
});

test('Workbench and WebServer serve subagent flows, on-demand subagent goal trees and offline exports', async (t) => {
  const root = await tempDir(t);
  const sessionUuid = '99999999-8888-4777-8666-555555555555';
  const parentLog = join(root, 'logs', `${sessionUuid}.jsonl`);
  const childLog = join(root, 'logs', sessionUuid, 'subagents', 'agent-sub42.jsonl');
  await mkdir(join(root, 'logs', sessionUuid, 'subagents'), { recursive: true });

  await writeFile(
    parentLog,
    jsonl([
      {
        type: 'user',
        sessionId: sessionUuid,
        uuid: 'u1',
        cwd: '/project',
        timestamp: '2026-11-21T08:00:00.000Z',
        message: { role: 'user', content: 'Investigate test flake' },
      },
      {
        type: 'assistant',
        sessionId: sessionUuid,
        uuid: 'a1',
        timestamp: '2026-11-21T08:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu_sub',
              name: 'Agent',
              input: {
                subagent_type: 'Explore',
                description: 'Reproduce timer race',
                prompt: 'Inspect timer retries in tests/retry.test.ts',
              },
            },
          ],
        },
      },
      {
        type: 'user',
        sessionId: sessionUuid,
        uuid: 'u2',
        timestamp: '2026-11-21T08:00:12.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_sub',
              content:
                'Found unawaited timer in retry helper.\n\nagentId: sub42\n<usage>total_tokens: 9400\ntool_uses: 4\nduration_ms: 8100</usage>',
            },
          ],
        },
      },
    ]),
  );

  await writeFile(
    childLog,
    jsonl([
      {
        type: 'user',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sub42',
        uuid: 'cu1',
        timestamp: '2026-11-21T08:00:03.000Z',
        message: { role: 'user', content: 'Inspect timer retries in tests/retry.test.ts' },
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sub42',
        uuid: 'ca1',
        timestamp: '2026-11-21T08:00:06.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'ct1',
              name: 'Read',
              input: { file_path: '/project/tests/retry.test.ts' },
            },
          ],
        },
      },
      {
        type: 'user',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sub42',
        uuid: 'cu2',
        timestamp: '2026-11-21T08:00:07.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'ct1', content: 'setTimeout(..., 50)' }],
        },
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: sessionUuid,
        agentId: 'sub42',
        uuid: 'ca2',
        timestamp: '2026-11-21T08:00:11.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found unawaited timer in retry helper.' }],
        },
      },
    ]),
  );

  async function writeCompletedRun(format: 'claude-code', sourcePath: string, outDir: string) {
    const conv = await convertTrajectory(format, sourcePath, join(root, 'conv-tmp'));
    const session = conv.sessions[0]!;
    const batchDir = join(outDir, 'goals', 'batch-0001-a1b2c3');
    await mkdir(batchDir, { recursive: true });
    const firstEv = session.events[0]!;
    await writeFile(
      join(outDir, 'analysis.manifest.json'),
      JSON.stringify({ format, sourcePath, language: 'en', details: [] }),
    );
    await writeFile(
      join(outDir, 'analysis.state.json'),
      JSON.stringify({ phase: 'complete', status: 'complete' }),
    );
    await writeFile(
      join(outDir, 'session.goals.state.json'),
      JSON.stringify({
        observedActions: session.actions.length,
        actions: session.actions.length,
        batches: 1,
        goals: 1,
        finished: true,
      }),
    );
    await writeFile(
      join(outDir, 'goals', 'batches.json'),
      JSON.stringify([
        { directory: 'batch-0001-a1b2c3', from: 1, to: session.actions.length, last: true },
      ]),
    );
    await writeFile(
      join(batchDir, 'input.json'),
      JSON.stringify({ events: session.events, actions: session.actions }),
    );
    const goalId = `${session.sessionId}/g1`;
    const snapshot = {
      schemaVersion: '0.1',
      runId: 'run-1',
      sessionId: session.sessionId,
      revision: 1,
      goals: [
        {
          id: goalId,
          parentId: null,
          title: 'Root goal',
          kind: 'goal',
          track: 'main',
          status: 'achieved',
          evidence: [{ source: firstEv.source, eventId: firstEv.id }],
          requirements: [],
          versions: [],
          incidents: [],
          skippedSteps: [],
        },
      ],
      constraints: [],
      assignments: session.actions.map((a) => ({
        actionId: a.id,
        target: { kind: 'goal', id: goalId },
        rationale: {
          text: 'Part of root goal',
          basis: 'observed',
          evidence: [{ source: firstEv.source, eventId: a.eventIds[0] ?? firstEv.id }],
        },
      })),
      relations: [],
      uncertainties: [],
    };
    await writeFile(join(batchDir, 'result.json'), JSON.stringify({ snapshot, accepted: true }));
    await writeFile(
      join(batchDir, 'display.json'),
      JSON.stringify({ goals: { g1: { short: 'Root goal', result: 'Done' } }, constraints: {} }),
    );
  }

  const parentAnalysisDir = join(root, 'external-parent');
  await writeCompletedRun('claude-code', parentLog, parentAnalysisDir);

  const spawnedCalls: (readonly string[])[] = [];
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath: join(root, 'config.json'),
    version: '0.1.0-test',
    mode: 'service',
    pollMs: 80,
    runAnalysis: async (args) => {
      spawnedCalls.push(args);
      const outIdx = args.indexOf('--out');
      const outDir = args[outIdx + 1]!;
      const source = args[1]!;
      await writeCompletedRun('claude-code', source, outDir);
      return 0;
    },
  });
  t.after(() => workbench.close());

  const parentSummary = await workbench.attach(parentAnalysisDir);
  const server = await startWebServer(workbench);
  t.after(() => server.close());
  const headers = {
    authorization: `Bearer ${server.token}`,
    origin: server.url.slice(0, -1),
    'content-type': 'application/json',
  };

  // 1. Parent analysis includes resolved subagent with hasTrace: true.
  const dataRes = await fetch(`${server.url}api/analyses/${parentSummary.id}`, { headers });
  assert.equal(dataRes.status, 200);
  const data = (await dataRes.json()) as AnalysisData;
  assert.equal(data.subagents?.length, 1);
  const sa = data.subagents![0]!;
  assert.equal(sa.agentType, 'Explore');
  assert.equal(sa.description, 'Reproduce timer race');
  assert.equal(sa.hasTrace, true);
  assert.equal(sa.analysis, undefined);

  // 2. Subagent flow endpoint converts child log on demand without LLM calls.
  const flowRes = await fetch(
    `${server.url}api/analyses/${parentSummary.id}/subagents/${sa.id}/actions`,
    { headers },
  );
  if (flowRes.status !== 200) throw new Error(`flowRes ${flowRes.status}: ${await flowRes.text()}`);
  assert.equal(flowRes.status, 200);
  const flow = (await flowRes.json()) as SessionActions;
  assert.equal(flow.actions.length, 3);
  assert.equal(spawnedCalls.length, 0);

  const evRes = await fetch(
    `${server.url}api/analyses/${parentSummary.id}/subagents/${sa.id}/actions/2`,
    { headers },
  );
  assert.equal(evRes.status, 200);
  const ev = (await evRes.json()) as ActionDetail;
  assert.match(ev.action.description, /Read.*retry\.test\.ts/);
  assert.ok(ev.events.length >= 2);

  // 3. On-demand subagent goal-tree analysis runs with --no-details and links back to parent.
  const startRes = await fetch(
    `${server.url}api/analyses/${parentSummary.id}/subagents/${sa.id}/analyze`,
    { method: 'POST', headers, body: '{}' },
  );
  assert.equal(startRes.status, 202);
  const deadline = Date.now() + 5000;
  let updated: AnalysisData = data;
  while (Date.now() < deadline) {
    updated = (await (
      await fetch(`${server.url}api/analyses/${parentSummary.id}`, { headers })
    ).json()) as AnalysisData;
    if (updated.subagents?.[0]?.analysis?.state === 'complete') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(spawnedCalls.length, 1);
  assert.ok(spawnedCalls[0]!.includes('--no-details'));
  assert.equal(updated.subagents?.[0]?.analysis?.state, 'complete');
  assert.equal(updated.subagents?.[0]?.analysis?.goals, 1);

  // 4. Exported offline HTML embeds both the parent subagents metadata and the child goal tree.
  const expRes = await fetch(`${server.url}api/analyses/${parentSummary.id}/export`, { headers });
  assert.equal(expRes.status, 200);
  const html = await expRes.text();
  const embeddedMatch =
    /<script id="tracemetis-page" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(embeddedMatch);
  const page = JSON.parse(embeddedMatch[1]!.replace(/\\u003c/g, '<')) as {
    analyses: AnalysisData[];
  };
  assert.equal(page.analyses.length, 2);
  assert.equal(page.analyses[0]!.subagents?.[0]?.analysis?.id, page.analyses[1]!.summary.id);

  // 5. Deleting the parent analysis also removes managed child subagent analyses cleanly.
  const delRes = await fetch(`${server.url}api/analyses/${parentSummary.id}`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delRes.status, 200);
  const remaining = (await (
    await fetch(`${server.url}api/analyses`, { headers })
  ).json()) as AnalysisSummary[];
  assert.equal(remaining.length, 0);
});
