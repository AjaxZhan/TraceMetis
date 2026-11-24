import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { LocalArtifactStore, publishProjectFiles, removeRuns } from '@tracemetis/local-store';
import { updateTrajectory, type TrajectorySession } from '@tracemetis/trajectory';
import { AGENT_FORMATS, type AgentFormat } from '@tracemetis/web';
import type { CliOutput } from './index.js';
import { t } from './locales.gen.js';

export const isFormat = (value: unknown): value is AgentFormat =>
  AGENT_FORMATS.includes(value as AgentFormat);
export const FORMAT_USAGE = AGENT_FORMATS.join('|');

function jsonLines(sessions: readonly TrajectorySession[], key: 'events' | 'actions'): string {
  const lines: string[] = [];
  for (const session of sessions) {
    for (const item of session[key]) lines.push(JSON.stringify(item) + '\n');
  }
  return lines.join('');
}

function actionsView(sessions: readonly TrajectorySession[]): string {
  const lines = [t('trajectory.lines.1'), ''];
  const kinds = {
    user: t('trajectory.user.1'),
    assistant: t('trajectory.assistant.1'),
    tool: t('trajectory.tool.1'),
    agent: 'Agent',
  };
  for (const session of sessions) {
    if (sessions.length > 1) lines.push('## ' + session.sessionId, '');
    for (const [index, action] of session.actions.entries()) {
      const time = action.startedAt?.match(/T(\d\d:\d\d:\d\d)/)?.[1];
      const body = Array.from(action.description)
        .slice(0, 600)
        .join('')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;');
      lines.push(
        `${index + 1}. ${time ? '`' + time + '` ' : ''}**${kinds[action.kind]}**：${body}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export const defaultWorkDirectory = () =>
  resolve(process.env.TRACEMETIS_WORK_DIR || join(homedir(), '.tracemetis'));

export interface Conversion {
  readonly runId: string;
  readonly revision: number;
  readonly eventsRead: number;
  readonly sessions: readonly TrajectorySession[];
  readonly actionsView: string;
}

const runIdOf = (format: AgentFormat, file: string) =>
  'trajectory/' + format + '/' + pathToFileURL(resolve(file)).href;

/** Converts a log into events and actions under the work directory; reruns read only appends. */
export async function convertTrajectory(
  format: AgentFormat,
  file: string,
  workDirectory: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<Conversion> {
  const store = new LocalArtifactStore(workDirectory);
  try {
    const path = resolve(file);
    const runId = runIdOf(format, path);
    const update = await updateTrajectory(
      format,
      path,
      {
        runId,
        signal,
        budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
      },
      store,
    );
    const revision = update.checkpoint!.revision;
    const project = await publishProjectFiles({
      workDirectory,
      sourceDirectory: update.sourceDirectory ?? dirname(path),
      stem: basename(path, extname(path)),
      runId,
      revision,
      files: {
        'events.jsonl': () => jsonLines(update.sessions, 'events'),
        'actions.jsonl': () => jsonLines(update.sessions, 'actions'),
        'actions_view.md': () => actionsView(update.sessions),
      },
    });
    return {
      runId,
      revision,
      eventsRead: update.eventsRead,
      sessions: update.sessions,
      actionsView: join(project.projectDirectory, project.stem + '.actions_view.md'),
    };
  } finally {
    store.close();
  }
}

/**
 * Removes the conversions of `logs` from the work directory, with the stored pieces no other
 * conversion shares; a log converted again later starts over. Returns the bytes freed.
 */
export function removeConversions(
  logs: readonly { readonly format: AgentFormat; readonly path: string }[],
  workDirectory: string,
  dryRun = false,
): Promise<number> {
  return removeRuns(
    workDirectory,
    logs.map((log) => runIdOf(log.format, log.path)),
    { dryRun },
  );
}

export async function runTrajectory(args: readonly string[], output: CliOutput): Promise<number> {
  const usage = `Usage: tracemetis trajectory <${FORMAT_USAGE}> <file.jsonl> [--work_dir <directory>]\n`;
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { work_dir: { type: 'string' }, checkpoint: { type: 'string' } },
    });
  } catch {
    output.stderr(usage);
    return 2;
  }
  const [format, file] = parsed.positionals;
  const { work_dir, checkpoint } = parsed.values;
  const explicit = work_dir ?? checkpoint;
  if (
    parsed.positionals.length !== 2 ||
    !file ||
    !isFormat(format) ||
    explicit === '' ||
    (work_dir !== undefined && checkpoint !== undefined)
  ) {
    output.stderr(usage);
    return 2;
  }
  try {
    const result = await convertTrajectory(
      format,
      file,
      explicit ? resolve(explicit) : defaultWorkDirectory(),
    );
    output.stdout(
      JSON.stringify({
        runId: result.runId,
        revision: result.revision,
        eventsRead: result.eventsRead,
        events: result.sessions.reduce((n, s) => n + s.events.length, 0),
        actions: result.sessions.reduce((n, s) => n + s.actions.length, 0),
        actionsView: result.actionsView,
      }) + '\n',
    );
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}
