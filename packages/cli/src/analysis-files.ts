import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  defaultPresentation,
  parsePresentation,
  validateSessionView,
  type SessionView,
} from '@tracemetis/runtime';
import {
  renderStaticPage,
  viewAnalysis,
  type AgentUsage,
  type AnalysisStage,
  type AnalysisSummary,
} from '@tracemetis/web';
import { RunReader } from './frames.js';
import { writeText } from './goal-run.js';

export const analysisPaths = (directory: string) => ({
  manifest: join(directory, 'analysis.manifest.json'),
  state: join(directory, 'analysis.state.json'),
  goalState: join(directory, 'session.goals.state.json'),
  lock: join(directory, '.running'),
  run: join(directory, 'goals'),
  presentation: join(directory, 'session.presentation.json'),
  page: join(directory, 'session.html'),
});

interface AgentRecord {
  readonly client: string;
  readonly model?: string;
  readonly config?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly reportedModel?: string;
}

const STAGE_ORDER: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

export interface AnalysisManifest {
  readonly format?: 'claude-code' | 'codex';
  readonly sourcePath?: string;
  readonly mode?: 'live';
  /** A stage the analysis skips is null. */
  readonly agents?: Readonly<Partial<Record<AnalysisStage, AgentRecord | null>>>;
  /** Archived inputs by path inside the analysis directory. */
  readonly inputHashes?: Readonly<Record<string, string>>;
}

export interface AnalysisStatus {
  readonly phase?: string;
  readonly status?: string;
  /** Detail cards written so far during the presentation phase. */
  readonly details?: { readonly done: number; readonly total: number; readonly failed: number };
  readonly error?: string;
  readonly exitCode?: number;
}

export interface GoalStatus {
  readonly observedActions?: number;
  readonly actions?: number;
  readonly batches?: number;
  readonly goals?: number;
  readonly finished?: boolean;
  /** The batch in progress and its stage. */
  readonly current?: {
    readonly stage: 'label' | 'organize' | 'name';
    readonly from: number;
    readonly to: number;
  };
  /** Goal stages with the models their calls reported. */
  readonly agents?: Readonly<Partial<Record<AnalysisStage, AgentRecord>>>;
}

/** Each stage's agent and model, with the model the backend reported once it has. */
export function agentUsage(files: Pick<AnalysisFiles, 'manifest' | 'goals'>): AgentUsage[] {
  const planned = files.manifest?.agents;
  if (!planned) return [];
  return STAGE_ORDER.flatMap((stage) => {
    const choice = planned[stage];
    if (!choice || typeof choice.client !== 'string') return [];
    const reported = files.goals?.agents?.[stage]?.reportedModel;
    const pick = <K extends keyof AgentRecord>(key: K) =>
      typeof choice[key] === 'string' ? { [key]: choice[key] } : {};
    return [
      {
        stage,
        client: choice.client,
        ...pick('model'),
        ...pick('config'),
        ...pick('provider'),
        ...pick('effort'),
        ...(reported && reported !== choice.model ? { reportedModel: reported } : {}),
      },
    ];
  });
}

export interface AnalysisFiles {
  readonly manifest?: AnalysisManifest;
  readonly state?: AnalysisStatus;
  readonly goals?: GoalStatus;
  /** A process holds the analysis lock and is still alive. */
  readonly active: boolean;
  readonly page: boolean;
  readonly updatedAt?: string;
}

async function optional<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    // A writer replaces files by rename, so a parse error is a torn read; try next time.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError)
      return undefined;
    throw error;
  }
}

export function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readAnalysisFiles(directory: string): Promise<AnalysisFiles> {
  const paths = analysisPaths(directory);
  const [manifest, state, goals, lock] = await Promise.all([
    optional<AnalysisManifest>(paths.manifest),
    optional<AnalysisStatus>(paths.state),
    optional<GoalStatus>(paths.goalState),
    optional<{ pid?: number }>(paths.lock),
  ]);
  const times = await Promise.all(
    [paths.state, paths.goalState].map((path) =>
      stat(path).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  const page = await stat(paths.page).then(
    () => true,
    () => false,
  );
  const latest = Math.max(...times);
  return {
    ...(manifest ? { manifest } : {}),
    ...(state ? { state } : {}),
    ...(goals ? { goals } : {}),
    active: alive(lock?.pid),
    page,
    ...(latest ? { updatedAt: new Date(latest).toISOString() } : {}),
  };
}

/**
 * The analysis as an exportable view with its timeline. An unfinished analysis shows its
 * latest committed tree; detail cards exist only once the presentation phase has run.
 */
export async function analysisView(directory: string, reader?: RunReader): Promise<SessionView> {
  const run = reader ?? new RunReader(analysisPaths(directory).run);
  const { frames } = await run.read(false);
  const last = frames.at(-1);
  if (!last) throw new Error('The analysis has no committed batch yet');
  const { events, actions } = await run.latestInput();
  const snapshot = last.snapshot;
  const saved = await optional<unknown>(analysisPaths(directory).presentation);
  let presentation = defaultPresentation(snapshot);
  if (saved !== undefined) {
    try {
      presentation = parsePresentation(saved, snapshot);
    } catch {
      // A presentation of an older revision no longer matches; keep the plain tree.
    }
  }
  const view: SessionView = {
    sessionId: snapshot.sessionId,
    events,
    actions,
    snapshot,
    presentation,
    timeline: frames,
  };
  validateSessionView(view);
  return view;
}

/**
 * The same analysis always renders the same bytes, so a resumed run reproduces its page and
 * the report hash. Pages are meant to be shared: they carry no local directory or log path.
 */
export async function renderAnalysisPage(
  directory: string,
  summary: Partial<AnalysisSummary> = {},
  reader?: RunReader,
): Promise<string> {
  const view = await analysisView(directory, reader);
  const agents = summary.agents ?? agentUsage(await readAnalysisFiles(directory));
  const root = view.snapshot.goals.find((goal) => goal.parentId === null);
  const named = root && (view.timeline?.at(-1)?.labels[root.id]?.title ?? root.title);
  const title =
    summary.title ?? (named ? `${named} · TraceMetis` : 'TraceMetis · ' + basename(directory));
  const { id, mode, state, format, phase } = summary;
  return renderStaticPage({
    title,
    generatedAt: view.timeline?.at(-1)?.committedAt ?? new Date().toISOString(),
    analyses: [
      viewAnalysis(view, {
        title,
        ...(id ? { id } : {}),
        ...(mode ? { mode } : {}),
        ...(state ? { state } : {}),
        ...(format ? { format } : {}),
        ...(phase ? { phase } : {}),
        ...(agents.length ? { agents } : {}),
      }),
    ],
  });
}

export async function writeAnalysisPage(
  directory: string,
  out = analysisPaths(directory).page,
  summary: Partial<AnalysisSummary> = {},
): Promise<string> {
  await writeText(out, await renderAnalysisPage(directory, summary));
  return out;
}
