import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseGoalSnapshot,
  type Action,
  type Display,
  type FrameLabel,
  type GoalSnapshot,
  type TimelineFrame,
  type TraceEvent,
} from '@tracemetis/runtime';
import type { GoalBatchRecord } from './goal-run.js';

const batchName = /^batch-(\d+)-[a-f0-9-]+$/;

/** Box text by node ID; display.json is keyed by IDs without the `<sessionId>/` prefix. */
export function frameLabels(snapshot: GoalSnapshot, display: Display): Record<string, FrameLabel> {
  const prefix = snapshot.sessionId + '/';
  const local = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  const labels: Record<string, FrameLabel> = {};
  const add = (id: string, title: string, box: Display['goals'][string] | undefined) => {
    if (!box?.short && !box?.result) return;
    labels[id] = { title: box.short || title, ...(box.result ? { result: box.result } : {}) };
  };
  for (const goal of snapshot.goals) add(goal.id, goal.title, display.goals[local(goal.id)]);
  for (const constraint of snapshot.constraints)
    add(constraint.id, constraint.description, display.constraints[local(constraint.id)]);
  return labels;
}

export interface RunProgress {
  readonly frames: readonly TimelineFrame[];
  /** Actions of the latest committed batch; earlier frames cover prefixes of this list. */
  readonly actions: readonly Action[];
  readonly finished: boolean;
  /** The batch whose model calls are in flight, when the run is active. */
  readonly analyzing?: { readonly from: number; readonly to: number };
}

interface BatchInput {
  readonly events: readonly TraceEvent[];
  readonly actions: readonly Action[];
}

async function json<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

async function missing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Reads a goal run directory as timeline frames. Committed batch directories never change,
 * so each is parsed once; an active run is re-read cheaply from `batches.json`.
 */
export class RunReader {
  private readonly frames = new Map<string, TimelineFrame>();
  private input: { directory: string; value: BatchInput } | undefined;
  private pending: { directory: string; to: number | undefined } | undefined;

  constructor(readonly directory: string) {}

  private async records(): Promise<{ records: readonly GoalBatchRecord[]; finished: boolean }> {
    const ranges = await missing(json<GoalBatchRecord[]>(join(this.directory, 'batches.json')));
    if (ranges) return { records: ranges, finished: ranges.at(-1)?.last ?? false };
    const checkpoint = await missing(
      json<{ records: GoalBatchRecord[]; finished: boolean }>(
        join(this.directory, 'checkpoint.json'),
      ),
    );
    return { records: checkpoint?.records ?? [], finished: checkpoint?.finished ?? false };
  }

  private async frame(record: GoalBatchRecord): Promise<TimelineFrame> {
    const cached = this.frames.get(record.directory);
    if (cached) return cached;
    if (!batchName.test(record.directory)) throw new Error('Invalid batch directory');
    const directory = join(this.directory, record.directory);
    const result = await json<{ snapshot: unknown; accepted: boolean }>(
      join(directory, 'result.json'),
    );
    const display =
      (await missing(json<Display>(join(directory, 'display.json')))) ??
      ({ goals: {}, constraints: {} } satisfies Display);
    const snapshot = parseGoalSnapshot(result.snapshot);
    const frame: TimelineFrame = {
      revision: snapshot.revision,
      actions: { from: record.from, to: record.to },
      committedAt: (await stat(join(directory, 'result.json'))).mtime.toISOString(),
      accepted: result.accepted,
      snapshot,
      labels: frameLabels(snapshot, display),
    };
    this.frames.set(record.directory, frame);
    return frame;
  }

  /** The latest committed batch input: the analyzed action prefix and its events. */
  async latestInput(): Promise<BatchInput> {
    const { records } = await this.records();
    const last = records.at(-1);
    if (!last) return { events: [], actions: [] };
    if (this.input?.directory !== last.directory)
      this.input = {
        directory: last.directory,
        value: await json<BatchInput>(join(this.directory, last.directory, 'input.json')),
      };
    return this.input.value;
  }

  /** `active` reports whether a process holds the run, so an abandoned batch is not shown. */
  async read(active: boolean): Promise<RunProgress> {
    const { records, finished } = await this.records();
    const frames: TimelineFrame[] = [];
    for (const record of records) frames.push(await this.frame(record));
    const { actions } = await this.latestInput();
    const analyzing = active ? await this.inFlight(records) : undefined;
    return { frames, actions, finished, ...(analyzing ? { analyzing } : {}) };
  }

  /**
   * The batch in flight in an active run. Null means one is starting and its input is not
   * written yet, so the caller should look again.
   */
  async analyzing(): Promise<{ from: number; to: number } | null | undefined> {
    return this.inFlight((await this.records()).records);
  }

  private async inFlight(records: readonly GoalBatchRecord[]) {
    const recorded = new Set(records.map((r) => r.directory));
    let newest: { name: string; index: number; time: number } | undefined;
    for (const entry of (await missing(readdir(this.directory, { withFileTypes: true }))) ?? []) {
      const match = batchName.exec(entry.name);
      if (!entry.isDirectory() || !match || recorded.has(entry.name)) continue;
      const index = Number(match[1]);
      // A new batch follows the last record; a repair replaces it.
      if (index !== records.length + 1 && index !== records.length) continue;
      const time = (await stat(join(this.directory, entry.name))).mtimeMs;
      if (!newest || time > newest.time) newest = { name: entry.name, index, time };
    }
    if (!newest) return undefined;
    if (this.pending?.directory !== newest.name || this.pending.to === undefined) {
      const input = await missing(
        json<BatchInput>(join(this.directory, newest.name, 'input.json')),
      ).catch(() => undefined);
      this.pending = { directory: newest.name, to: input?.actions.length };
    }
    if (this.pending.to === undefined) return null;
    const from =
      newest.index === records.length + 1
        ? (records.at(-1)?.to ?? 0) + 1
        : (records.at(-1)?.from ?? 1);
    return from <= this.pending.to ? { from, to: this.pending.to } : undefined;
  }
}
