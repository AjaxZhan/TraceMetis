import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Action,
  ArtifactBinding,
  ArtifactRef,
  ArtifactStore,
  Checkpoint,
  RunContext,
  StageRecord,
  TraceEvent,
} from '@tracemetis/core';
import { actionStage, groupActions } from './actions.js';
import antigravity, { antigravitySource } from './antigravity.js';
import claude, { claudeCodeSource } from './claude-code.js';
import codex, { codexSource } from './codex.js';
import cursor, { cursorSource } from './cursor.js';
import { TraceRewrittenError } from './jsonl.js';
import pi, { piSource } from './pi.js';
import workbuddy, { workbuddySource } from './workbuddy.js';

const formats = {
  'claude-code': { source: claudeCodeSource, manifest: claude.manifest },
  codex: { source: codexSource, manifest: codex.manifest },
  cursor: { source: cursorSource, manifest: cursor.manifest },
  workbuddy: { source: workbuddySource, manifest: workbuddy.manifest },
  antigravity: { source: antigravitySource, manifest: antigravity.manifest },
  pi: { source: piSource, manifest: pi.manifest },
};
export type TrajectoryFormat = keyof typeof formats;

export interface TrajectorySession {
  readonly sessionId: string;
  readonly events: readonly TraceEvent[];
  readonly actions: readonly Action[];
}
export interface TrajectoryUpdate {
  readonly sourceDirectory?: string;
  readonly checkpoint: Checkpoint | null;
  /** Events emitted by this bounded source read, before ID deduplication. */
  readonly eventsRead: number;
  readonly sessions: readonly TrajectorySession[];
}

async function readList<T extends { sessionId: string }>(
  store: ArtifactStore,
  ref: ArtifactRef,
  sessionId: string,
  context: RunContext,
): Promise<T[]> {
  const value: unknown = JSON.parse(new TextDecoder().decode(await store.read(ref, context)));
  if (
    !Array.isArray(value) ||
    !value.every((item) => item?.sessionId === sessionId && typeof item.id === 'string')
  ) {
    throw new Error('Invalid session artifact in trajectory checkpoint');
  }
  return value;
}

async function restore(
  cp: Checkpoint,
  store: ArtifactStore,
  context: RunContext,
): Promise<Map<string, TrajectorySession>> {
  const sessions = new Map<string, TrajectorySession>();
  const bindings = new Map<string, Map<string, ArtifactRef>>();
  for (const { sessionId, key, ref } of cp.artifacts) {
    if (!sessionId || (key !== 'trace.events' && key !== 'trace.actions'))
      throw new Error('Unexpected trajectory checkpoint artifact');
    const pair = bindings.get(sessionId) ?? new Map<string, ArtifactRef>();
    if (pair.has(key)) throw new Error('Duplicate trajectory checkpoint binding');
    pair.set(key, ref);
    bindings.set(sessionId, pair);
  }
  for (const [sessionId, pair] of bindings) {
    const e = pair.get('trace.events');
    const a = pair.get('trace.actions');
    if (!e || !a) throw new Error('Incomplete trajectory checkpoint');
    const events = await readList<TraceEvent>(store, e, sessionId, context);
    const actions = await readList<Action>(store, a, sessionId, context);
    sessions.set(sessionId, { sessionId, events, actions });
  }
  return sessions;
}

const emptyConfigHash = createHash('sha256').update('{}').digest('hex');

async function saveSession(session: TrajectorySession, store: ArtifactStore, context: RunContext) {
  const write = (value: readonly unknown[]) =>
    store.write(Buffer.from(JSON.stringify(value)), 'application/json', context);
  const events = await write(session.events);
  const actions = await write(session.actions);
  const { sessionId } = session;
  const bindings: ArtifactBinding[] = [
    { key: 'trace.events', sessionId, ref: events },
    { key: 'trace.actions', sessionId, ref: actions },
  ];
  const stage: StageRecord = {
    stageId: actionStage.id,
    stageVersion: actionStage.version,
    sessionId,
    configurationHash: emptyConfigHash,
    inputs: [{ key: 'trace.events', sessionId, contentHash: events.contentHash }],
    attempts: [{ output: actions, issues: [], checks: [] }],
  };
  return { bindings, stage };
}

/** Read one append-only file up to its current boundary. A store opts the run into restart recovery. */
export async function updateTrajectory(
  format: TrajectoryFormat,
  file: string,
  context: RunContext,
  store?: ArtifactStore,
): Promise<TrajectoryUpdate> {
  const { source, manifest } = formats[format];
  const uri = pathToFileURL(file.startsWith('file:') ? fileURLToPath(file) : file).href;
  const input = { sourceId: manifest.id, source: { uri, locator: 'file' } };
  const configurationHash = createHash('sha256')
    .update(
      JSON.stringify([
        'trajectory-v2',
        manifest.id,
        manifest.version,
        actionStage.id,
        actionStage.version,
      ]),
    )
    .digest('hex');
  const previous = (await store?.loadCheckpoint(context.runId, context)) ?? null;
  const saved = previous?.cursors[0];
  if (
    previous &&
    (previous.cursors.length !== 1 ||
      !saved ||
      saved.input.sourceId !== input.sourceId ||
      saved.input.source.uri !== uri ||
      saved.input.source.locator !== 'file')
  ) {
    throw new Error('Run ID already belongs to another trajectory input');
  }
  // Changing the decoder or grouping rule requires replay from the beginning.
  let base = previous?.configurationHash === configurationHash ? previous : null;
  let sessions =
    base && store ? await restore(base, store, context) : new Map<string, TrajectorySession>();
  let appended = new Map<string, TraceEvent[]>();
  let cursor = base ? saved?.cursor : undefined;
  let eventsRead = 0;
  let complete = false;
  let sourceDirectory: string | undefined;
  const read = async () => {
    for await (const batch of source.read(input.source, context, cursor)) {
      eventsRead += batch.events.length;
      for (const event of batch.events) {
        const tail = appended.get(event.sessionId);
        if (tail) tail.push(event);
        else appended.set(event.sessionId, [event]);
      }
      sourceDirectory = batch.sourceDirectory;
      cursor = batch.cursor;
      complete = batch.complete;
    }
  };
  try {
    await read();
  } catch (error) {
    // A log rewritten in place, as Cursor does with its transcripts, is converted afresh.
    if (!(error instanceof TraceRewrittenError) || !base) throw error;
    base = null;
    sessions = new Map();
    appended = new Map();
    cursor = undefined;
    eventsRead = 0;
    await read();
  }
  if (!complete || cursor === undefined)
    throw new Error('Trajectory read ended without a final cursor');
  const changed = new Set<string>();
  for (const [sessionId, tail] of appended) {
    const prefix = sessions.get(sessionId)?.events ?? [];
    const ids = new Set(prefix.map((event) => event.id));
    const events = [...prefix];
    for (const event of tail) {
      if (ids.has(event.id)) continue;
      events.push(event);
      ids.add(event.id);
    }
    if (events.length !== prefix.length) {
      sessions.set(sessionId, { sessionId, events, actions: groupActions(events) });
      changed.add(sessionId);
    }
  }
  const result = {
    sessions: [...sessions.values()],
    eventsRead,
    ...(sourceDirectory ? { sourceDirectory } : {}),
  };
  context.signal.throwIfAborted();
  if (!store || (base && saved?.cursor === cursor && !changed.size))
    return { ...result, checkpoint: base };

  const artifacts: ArtifactBinding[] = [];
  const stages: StageRecord[] = [];
  // Keep first-seen session order across revisions, including unchanged sessions.
  for (const session of sessions.values()) {
    if (changed.has(session.sessionId)) {
      const { bindings, stage } = await saveSession(session, store, context);
      artifacts.push(...bindings);
      stages.push(stage);
    } else {
      artifacts.push(
        ...base!.artifacts.filter((binding) => binding.sessionId === session.sessionId),
      );
      stages.push(...base!.stages.filter((stage) => stage.sessionId === session.sessionId));
    }
  }
  const checkpoint: Checkpoint = {
    runId: context.runId,
    revision: (previous?.revision ?? 0) + 1,
    configurationHash,
    artifacts,
    stages,
    cursors: [{ input, cursor }],
  };
  await store.commitCheckpoint(checkpoint, previous?.revision ?? null, context);
  return { ...result, checkpoint };
}
