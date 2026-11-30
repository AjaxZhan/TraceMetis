import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentFormat, ScanProgress, SessionEntry } from '@tracemetis/web';
import { SessionLibrary } from '../packages/cli/dist/library.js';
import { isOwnClaudeProject, isOwnWorkspace, sshTargets } from '../packages/cli/dist/ssh.js';

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracemetis-ssh-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const claudeRows = (session: string, cwd: string, request: string) => [
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-0',
    cwd,
    timestamp: '2026-01-01T10:00:00.000Z',
    message: { role: 'user', content: '<command-name>/clear</command-name>' },
  },
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-1',
    isMeta: true,
    message: { role: 'user', content: 'Caveat: local command output' },
  },
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-2',
    message: { role: 'user', content: [{ type: 'text', text: request }] },
  },
  {
    type: 'assistant',
    sessionId: session,
    uuid: session + '-3',
    message: { content: [{ type: 'text', text: 'On it.' }] },
  },
];

const codexRows = (id: string, request: string) => [
  {
    type: 'session_meta',
    timestamp: '2026-01-02T09:00:00.000Z',
    payload: { id, cwd: '/srv/codex', timestamp: '2026-01-02T09:00:00.000Z' },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      id: id + '-u1',
      content: [{ type: 'input_text', text: request }],
    },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      id: id + '-a1',
      content: [{ type: 'output_text', text: 'Done.' }],
    },
  },
];

const cursorRows = (request: string) => [
  {
    role: 'user',
    message: { content: [{ type: 'text', text: `<user_query>\n${request}\n</user_query>` }] },
  },
  { role: 'assistant', message: { content: [{ type: 'text', text: 'Built it.' }] } },
];

/**
 * A stand-in for ssh: it drops the options, answers only for `box`, prints a line as a noisy
 * shell profile would, and runs the command here with the remote home as HOME.
 */
async function fakeSsh(root: string, home: string) {
  const command = join(root, 'ssh');
  await writeFile(
    command,
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -G) printf 'controlpath none\\n'; exit 0 ;;
    -F|-o|-p|-l|-i|-J) shift 2 ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
host=$1; shift
[ "$host" = box ] || { echo "ssh: Could not resolve hostname $host: Name or service not known" >&2; exit 255; }
echo "Welcome to box"
unset CLAUDE_CONFIG_DIR CODEX_HOME WORKBUDDY_CONFIG_DIR
HOME=${JSON.stringify(home)}; export HOME
cd "$HOME" || exit 1
exec /bin/sh -c "$*"
`,
  );
  await chmod(command, 0o755);
  const config = join(root, 'ssh_config');
  await writeFile(config, 'Host box\n  HostName box.example\nHost down\n');
  return { command, config };
}

/** A remote home with sessions of three agents, a child-agent log and a TraceMetis labeler. */
async function remoteHome(root: string) {
  const home = join(root, 'remote-home');
  const app = join(home, '.claude', 'projects', '-srv-app');
  await mkdir(join(app, 'r1', 'subagents'), { recursive: true });
  await writeFile(join(app, 'r1.jsonl'), jsonl(claudeRows('r1', '/srv/app', 'Deploy the service')));
  await writeFile(
    join(app, 'r1', 'subagents', 'agent-x.jsonl'),
    jsonl(claudeRows('x', '/srv/app', 'child')),
  );
  const labeler = join(home, '.claude', 'projects', '-labeler');
  await mkdir(labeler, { recursive: true });
  await writeFile(
    join(labeler, 'l1.jsonl'),
    jsonl(claudeRows('l1', join(home, '.tracemetis', 'agents', 'x'), 'Label these actions')),
  );
  // Claude Code names a project folder after its working directory.
  const ownCwd = join(home, '.tracemetis', 'agents', 'claude-1');
  const own = join(home, '.claude', 'projects', ownCwd.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(own, { recursive: true });
  await writeFile(join(own, 'n1.jsonl'), jsonl(claudeRows('n1', ownCwd, 'Name these goals')));
  // A TraceMetis whose state directory is not in the home folder ran this one.
  const movedCwd = join(home, 'viz', 'data', 'agents', 'claude', 'workspaces', 'labeler-XKqag1');
  const moved = join(home, '.claude', 'projects', movedCwd.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(moved, { recursive: true });
  await writeFile(join(moved, 'm1.jsonl'), jsonl(claudeRows('m1', movedCwd, 'Label these too')));
  const day = join(home, '.codex', 'sessions', '2026', '01', '02');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, 'rollout-a.jsonl'), jsonl(codexRows('thread-a', 'Refactor the cache')));
  await writeFile(
    join(home, '.codex', 'session_index.jsonl'),
    jsonl([{ id: 'thread-a', thread_name: 'Cache refactor' }]),
  );
  // Cursor names the project folder after the workspace, which exists on the host.
  const workspace = join(home, 'work', 'web');
  await mkdir(workspace, { recursive: true });
  const project = workspace.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const chat = join(home, '.cursor', 'projects', project, 'agent-transcripts', 'chat1');
  await mkdir(chat, { recursive: true });
  await writeFile(join(chat, 'chat1.jsonl'), jsonl(cursorRows('Build the web page')));
  await mkdir(join(home, 'elsewhere'), { recursive: true });
  await writeFile(
    join(home, 'elsewhere', 'solo.jsonl'),
    jsonl(codexRows('solo', 'Write the release notes')),
  );
  return { home, app, day, workspace, own, moved };
}

test('the SSH configuration lists the hosts it names, following Include', async (t) => {
  const home = await temporary(t);
  await mkdir(join(home, '.ssh', 'conf.d'), { recursive: true });
  await writeFile(
    join(home, '.ssh', 'config'),
    [
      '# hosts',
      'Host box',
      '  HostName 10.0.0.5',
      '  User me',
      '  Port 2222',
      'Host *.corp !bad',
      '  User wild',
      'Host a b',
      '  HostName shared',
      '  HostName ignored',
      'Host *.example',
      '  Include conf.d/*.conf',
      'Match host box',
      '  HostName matched',
      'Host=c',
      'Host *',
      '  User everyone',
    ].join('\n'),
  );
  await writeFile(join(home, '.ssh', 'conf.d', 'one.conf'), 'Host d\n  HostName d.example\n');
  await writeFile(join(home, '.ssh', 'conf.d', '.hidden.conf'), 'Host hidden\n');
  assert.deepEqual(await sshTargets({}, home), [
    { name: 'box', hostname: '10.0.0.5', user: 'me', port: '2222' },
    { name: 'a', hostname: 'shared' },
    { name: 'b', hostname: 'shared' },
    { name: 'd', hostname: 'd.example' },
    { name: 'c' },
  ]);
  assert.deepEqual(await sshTargets({ config: join(home, 'missing') }, home), []);
});

test('a scan of an SSH host copies its logs, converts them here and copies only appends again', async (t) => {
  const root = await temporary(t);
  const remote = await remoteHome(root);
  const ssh = await fakeSsh(root, remote.home);
  const workDirectory = join(root, 'work');
  const library = await SessionLibrary.open({ workDirectory, ssh, onChange() {} });
  t.after(() => library.close());
  await library.setConsent(true);

  assert.deepEqual(
    (await library.targets()).map((target) => target.name),
    ['box', 'down'],
  );
  await assert.rejects(library.scanAndWait(undefined, 'elsewhere'), /not a host in your SSH/);

  // An earlier scan copied the logs of TraceMetis's own agents too.
  const ownCopy = join(workDirectory, 'remote', 'box', remote.own);
  await mkdir(ownCopy, { recursive: true });
  await writeFile(join(ownCopy, 'old.jsonl'), '');

  const seen: ScanProgress[] = [];
  const first = await library.scanAndWait((p) => seen.push(p), 'box');
  assert.equal(first.state, 'done', first.error);
  assert.equal(first.target, 'box');
  assert.ok(seen.some((p) => p.state === 'copying' && p.copy && p.copy.total >= 5));
  assert.equal(first.found, 3, 'the labeler TraceMetis ran on the host is left out');
  await assert.rejects(
    stat(ownCopy),
    { code: 'ENOENT' },
    "TraceMetis's own agents are not copied, and earlier copies of them go",
  );
  assert.equal(first.converted, 3);

  const entries = library.list();
  const claude = entries.find((e) => e.format === 'claude-code')!;
  const codex = entries.find((e) => e.format === 'codex')!;
  const cursor = entries.find((e) => e.format === 'cursor')!;
  assert.deepEqual(claude.remote, { target: 'box', path: join(remote.app, 'r1.jsonl') });
  assert.equal(claude.path, join(workDirectory, 'remote', 'box', join(remote.app, 'r1.jsonl')));
  assert.equal(claude.title, 'Deploy the service');
  assert.equal(claude.directory, '/srv/app');
  assert.ok(claude.conversion && claude.conversion.actions >= 2);
  assert.equal(codex.title, 'Cache refactor', 'thread names are copied with the logs');
  assert.equal(codex.request, 'Refactor the cache');
  assert.equal(cursor.title, 'Build the web page');
  assert.equal(cursor.directory, remote.workspace, 'the workspace is found on the host');
  const child = join(
    workDirectory,
    'remote',
    'box',
    remote.app,
    'r1',
    'subagents',
    'agent-x.jsonl',
  );
  assert.ok((await stat(child)).isFile(), 'child-agent logs are copied beside their session');
  assert.ok(
    Math.abs(
      (await stat(claude.path)).mtimeMs - (await stat(join(remote.app, 'r1.jsonl'))).mtimeMs,
    ) < 1000,
    'a copy keeps the time of its log, to the second some hosts report',
  );

  const unchanged = await library.scanAndWait(undefined, 'box');
  assert.equal(unchanged.pending, 0);
  assert.equal(unchanged.copy?.total, 0, 'nothing is copied again');

  const reply = jsonl([
    {
      type: 'assistant',
      sessionId: 'r1',
      uuid: 'r1-4',
      message: { content: [{ type: 'text', text: 'Deployed.' }] },
    },
  ]);
  await appendFile(join(remote.app, 'r1.jsonl'), reply);
  const grown = await library.scanAndWait(undefined, 'box');
  assert.equal(grown.pending, 1);
  assert.equal(grown.copy?.total, 1);
  assert.ok(
    grown.copy!.totalBytes < Buffer.byteLength(reply) + 4096 + 1,
    'only the appended bytes and a check of the ones before them are read',
  );
  assert.equal(
    await readFile(claude.path, 'utf8'),
    await readFile(join(remote.app, 'r1.jsonl'), 'utf8'),
  );
  const updated = library.get(claude.id)!;
  assert.ok(updated.conversion!.revision > claude.conversion!.revision);
  assert.ok(updated.conversion!.events > claude.conversion!.events);

  // A log rewritten in place, not only extended, is copied whole.
  const rollout = join(remote.day, 'rollout-a.jsonl');
  await writeFile(rollout, jsonl(codexRows('thread-a', 'Rewrite the cache from scratch, please')));
  const rewritten = await library.scanAndWait(undefined, 'box');
  assert.equal(rewritten.state, 'done', rewritten.error);
  assert.equal(await readFile(codex.path, 'utf8'), await readFile(rollout, 'utf8'));

  const down = await library.scanAndWait(undefined, 'down');
  assert.equal(down.state, 'failed');
  assert.match(down.error ?? '', /Could not connect to down: ssh: Could not resolve hostname/);
});

test('the workspaces of TraceMetis’s agents are known by their shape wherever the state directory is', () => {
  const workspace = '/data/me/viz/data/tracemetis/agents/claude/workspaces/labeler-XKqag1';
  for (const path of [
    workspace,
    workspace + '/src',
    '/srv/state/agents/codex/cli-workspaces/call-a1B2c3',
    'C:\\state\\agents\\pi\\workspaces\\namer-a1B2c3',
  ])
    assert.ok(isOwnWorkspace(path), path);
  for (const path of [
    '/work/agents/claude/workspaces/website',
    '/work/agents/claude/workspaces/labeler-1',
    '/work/agents/claude/workspaces/labeler-XKqag12',
    '/work/agents/gpt/workspaces/labeler-XKqag1',
    '/work/my-agents/claude/workspaces/labeler-XKqag1',
  ])
    assert.ok(!isOwnWorkspace(path), path);
  const home = '/home/me';
  assert.ok(isOwnClaudeProject(workspace.replace(/[^A-Za-z0-9]/g, '-'), home));
  assert.ok(isOwnClaudeProject('-home-me--tracemetis-agents-claude-1', home));
  assert.ok(!isOwnClaudeProject('-work-agents-claude-workspaces-website', home));
});

test('a host scan leaves out the agents of a state directory outside the home folder, and what earlier scans took of them', async (t) => {
  const root = await temporary(t);
  const remote = await remoteHome(root);
  const ssh = await fakeSsh(root, remote.home);
  const workDirectory = join(root, 'work');
  const open = () => SessionLibrary.open({ workDirectory, ssh, onChange() {} });

  // A scan before this one copied the labeler's log and listed its session.
  const before = await open();
  const listed = await before.import(join(remote.moved, 'm1.jsonl'), undefined, 'box');
  await before.close();
  const index = join(workDirectory, 'sessions', 'index.json');
  const saved = JSON.parse(await readFile(index, 'utf8')) as { sessions: SessionEntry[] };
  await writeFile(
    index,
    JSON.stringify({ ...saved, sessions: saved.sessions.map((e) => ({ ...e, origin: 'scan' })) }),
  );
  const copy = join(workDirectory, 'remote', 'box', remote.moved);
  const projects = async () => readdir(join(workDirectory, 'projects'), { recursive: true });
  assert.ok((await stat(copy)).isDirectory());
  assert.ok((await projects()).some((p) => p.includes('m1.')));

  const library = await open();
  t.after(() => library.close());
  await library.setConsent(true);
  const scan = await library.scanAndWait(undefined, 'box');
  assert.equal(scan.state, 'done', scan.error);
  assert.equal(scan.found, 3);
  assert.equal(library.get(listed.id), undefined, 'the session listed before is gone');
  await assert.rejects(stat(copy), { code: 'ENOENT' }, 'its copy is not kept or copied again');
  assert.ok(!(await projects()).some((p) => p.includes('m1.')), 'its conversion goes too');
});

test('a host scan copies only the recent logs of the chosen agents, and a clean-up removes old copies', async (t) => {
  const root = await temporary(t);
  const remote = await remoteHome(root);
  const ssh = await fakeSsh(root, remote.home);
  const workDirectory = join(root, 'work');
  const log = join(remote.app, 'r1.jsonl');
  const childLog = join(remote.app, 'r1', 'subagents', 'agent-x.jsonl');
  const past = new Date(Date.now() - 40 * 86_400_000);
  for (const file of [log, childLog]) await utimes(file, past, past);
  let scope = { days: 30, moreActionsThan: 0, agents: ['claude-code', 'codex'] as AgentFormat[] };
  const library = await SessionLibrary.open({
    workDirectory,
    ssh,
    scope: async () => scope,
    onChange() {},
  });
  t.after(() => library.close());
  await library.setConsent(true);
  const mirror = join(workDirectory, 'remote', 'box');

  const first = await library.scanAndWait(undefined, 'box');
  assert.equal(first.state, 'done', first.error);
  assert.deepEqual(
    library.list().map((e) => e.format),
    ['codex'],
    'Cursor is not scanned and the Claude Code log is too old',
  );
  await assert.rejects(stat(join(mirror, log)), { code: 'ENOENT' }, 'an old log is not copied');

  scope = { ...scope, days: 60 };
  const wider = await library.scanAndWait(undefined, 'box');
  assert.equal(wider.found, 2);
  assert.ok((await stat(join(mirror, childLog))).isFile(), 'its child agents come with it');

  const before = Date.now() - 30 * 86_400_000;
  const preview = await library.cleanUp({ before, cache: false, mirrors: true, dryRun: true });
  assert.equal(preview.sessions, 1);
  assert.equal(preview.mirrors, 1);
  assert.ok(preview.mirrorBytes > 0);
  assert.equal(preview.cacheBytes, 0);
  assert.ok((await stat(join(mirror, log))).isFile(), 'a dry run removes nothing');
  const done = await library.cleanUp({ before, cache: false, mirrors: true });
  assert.deepEqual(done, preview);
  await assert.rejects(stat(join(mirror, log)), { code: 'ENOENT' });
  await assert.rejects(stat(join(mirror, remote.app, 'r1')), { code: 'ENOENT' });
  assert.deepEqual(
    library.list().map((e) => e.format),
    ['codex'],
  );
  assert.ok((await stat(join(mirror, remote.day, 'rollout-a.jsonl'))).isFile());
});

test('a log on an SSH host is added by its path and follows rescans of the host', async (t) => {
  const root = await temporary(t);
  const remote = await remoteHome(root);
  const ssh = await fakeSsh(root, remote.home);
  const library = await SessionLibrary.open({
    workDirectory: join(root, 'work'),
    ssh,
    onChange() {},
  });
  t.after(() => library.close());

  const listed = await library.completeRemote('~/.claude/projects/', 'box');
  assert.equal(listed.base, '~/.claude/projects/');
  assert.deepEqual(
    listed.entries.map((e) => e.name).sort(),
    ['-labeler', '-srv-app', basename(remote.own), basename(remote.moved)].sort(),
  );
  const logs = await library.completeRemote('~/elsewhere/SO', 'box');
  assert.equal(logs.entries.length, 1);
  assert.equal(logs.entries[0]!.name, 'solo.jsonl');
  assert.match(logs.entries[0]!.modified ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual((await library.completeRemote('~/missing/', 'box')).entries, []);
  await assert.rejects(library.completeRemote('~/', 'elsewhere'), /not a host/);

  await assert.rejects(
    library.import('~/elsewhere/none.jsonl', undefined, 'box'),
    /No such file on box/,
  );
  await assert.rejects(library.import('~/elsewhere', undefined, 'box'), /Not a file on box/);
  const entry = await library.import('~/elsewhere/solo.jsonl', undefined, 'box');
  const file = join(remote.home, 'elsewhere', 'solo.jsonl');
  assert.equal(entry.origin, 'import');
  assert.equal(entry.format, 'codex');
  assert.deepEqual(entry.remote, { target: 'box', path: file });
  assert.equal(entry.title, 'Write the release notes');
  assert.ok(entry.conversion && !entry.error);

  // The file is outside the folders a scan reads, so a rescan of the host copies it by name.
  await library.setConsent(true);
  await appendFile(
    file,
    jsonl([
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          id: 'solo-u2',
          content: [{ type: 'input_text', text: 'Add the migration notes too' }],
        },
      },
    ]),
  );
  const rescan = await library.scanAndWait(undefined, 'box');
  assert.equal(rescan.state, 'done', rescan.error);
  const after = library.get(entry.id)!;
  assert.equal(after.origin, 'import');
  assert.ok(after.conversion!.userMessages > entry.conversion!.userMessages);
});
