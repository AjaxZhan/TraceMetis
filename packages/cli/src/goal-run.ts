import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  analyzeGoalBatch,
  emptyDisplay,
  goalBatches,
  nameBatch,
  type Action,
  type Display,
  type GoalBatchResult,
  type LabelerOptions,
  type NamerOptions,
  type NamingResult,
  type SessionStageContext,
  type TraceEvent,
} from '@tracemetis/runtime';
import { claudeCodeSource, codexSource, groupActions } from '@tracemetis/trajectory';

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeText(path, JSON.stringify(value, null, 2) + '\n');
}

export async function writeText(path: string, value: string | Uint8Array): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, value);
  await rename(temporary, path);
}

export interface GoalBatchRecord {
  readonly from: number;
  readonly to: number;
  readonly last: boolean;
  readonly updatedActions: readonly number[];
  readonly directory: string;
  readonly observed: number;
}

interface BatchInput {
  readonly events: readonly TraceEvent[];
  readonly actions: readonly Action[];
  readonly inputHash?: string;
  readonly cursor?: string;
}

export interface GoalRunCheckpoint {
  readonly version: 1;
  readonly runId: string;
  readonly events: readonly TraceEvent[];
  readonly observed: number;
  readonly cursor?: string;
  readonly inputHash?: string;
  readonly pendingRecord?: boolean;
  readonly records: readonly GoalBatchRecord[];
  readonly finished: boolean;
}

export interface GoalRunBatch {
  readonly record: GoalBatchRecord;
  readonly input: BatchInput;
  readonly result: GoalBatchResult;
  /** display.json: box names and conclusions up to this batch. */
  readonly display: Display;
}

export interface GoalRunView {
  readonly checkpoint: GoalRunCheckpoint;
  readonly batches: readonly GoalRunBatch[];
  readonly observedActions: number;
  readonly bufferedActions: number;
}

export interface GoalRunOptions {
  readonly directory: string;
  readonly input: string;
  readonly format: 'claude-code' | 'codex';
  readonly context: SessionStageContext;
  readonly models: (
    directory: string,
    actions: readonly Action[],
    events: readonly TraceEvent[],
  ) => {
    labeler: LabelerOptions;
    /** Without a namer, boxes show the working names. */
    namer?: NamerOptions;
    close(): Promise<void>;
  };
  readonly onUpdate: (view: GoalRunView) => Promise<void>;
}

/** One durable run shared by bounded reads, file watching and completed-file replay. */
export class GoalRun {
  private checkpoint: GoalRunCheckpoint;
  private readonly batches: GoalRunBatch[] = [];
  private redone = false;

  private constructor(
    private readonly options: GoalRunOptions,
    checkpoint: GoalRunCheckpoint,
  ) {
    this.checkpoint = checkpoint;
  }

  static async open(options: GoalRunOptions): Promise<GoalRun> {
    let checkpoint: GoalRunCheckpoint;
    try {
      checkpoint = JSON.parse(
        await readFile(join(options.directory, 'checkpoint.json'), 'utf8'),
      ) as GoalRunCheckpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      checkpoint = {
        version: 1,
        runId: options.context.runId,
        events: [],
        observed: 0,
        records: [],
        finished: false,
      };
      await writeJson(join(options.directory, 'checkpoint.json'), checkpoint);
    }
    if (
      checkpoint.version !== 1 ||
      !Array.isArray(checkpoint.events) ||
      !Array.isArray(checkpoint.records) ||
      typeof checkpoint.runId !== 'string' ||
      typeof checkpoint.finished !== 'boolean' ||
      !Number.isSafeInteger(checkpoint.observed) ||
      checkpoint.observed < 0 ||
      checkpoint.observed > checkpoint.events.length
    )
      throw new Error('Invalid goal run checkpoint');
    const run = new GoalRun(options, checkpoint);
    for (const record of checkpoint.records) {
      if (
        typeof record.directory !== 'string' ||
        !/^batch-\d+-[a-f0-9-]+$/.test(record.directory) ||
        basename(record.directory) !== record.directory ||
        record.directory.includes('\\')
      )
        throw new Error('Invalid batch directory');
      const directory = join(options.directory, record.directory);
      const input = JSON.parse(await readFile(join(directory, 'input.json'), 'utf8')) as BatchInput;
      const result = JSON.parse(
        await readFile(join(directory, 'result.json'), 'utf8'),
      ) as GoalBatchResult;
      const display = JSON.parse(
        await readFile(join(directory, 'display.json'), 'utf8'),
      ) as Display;
      const previous = run.batches.at(-1);
      const final = result.rounds.at(-1);
      if (
        !Number.isSafeInteger(record.observed) ||
        record.observed > checkpoint.observed ||
        record.observed < (previous?.record.observed ?? 0) ||
        typeof record.last !== 'boolean' ||
        !Array.isArray(record.updatedActions) ||
        record.updatedActions.some(
          (n: number) => !Number.isSafeInteger(n) || n < 1 || n >= record.from,
        ) ||
        record.from !== (previous?.record.to ?? 0) + 1 ||
        record.to !== input.actions.length ||
        !isDeepStrictEqual(input.actions, groupActions(input.events)) ||
        result.snapshot.revision !== run.batches.length + 1 ||
        result.snapshot.runId !== checkpoint.runId ||
        result.state.labels.labels.some(
          (l) => typeof l.action !== 'number' || l.action > record.to,
        ) ||
        !final ||
        !isDeepStrictEqual(final.issues, result.issues) ||
        result.accepted !== !result.issues.length ||
        !display ||
        typeof display.goals !== 'object' ||
        typeof display.constraints !== 'object'
      )
        throw new Error('Invalid goal batch checkpoint: ' + record.directory);
      const available = new Map(
        checkpoint.events.slice(0, record.observed).map((event) => [event.id, event]),
      );
      if (input.events.some((event) => !isDeepStrictEqual(event, available.get(event.id))))
        throw new Error('Batch contains unavailable events');
      run.batches.push({ record, input, result, display });
    }
    return run;
  }

  get view(): GoalRunView {
    const observedActions = groupActions(
      this.checkpoint.events.slice(0, this.checkpoint.observed),
    ).length;
    return {
      checkpoint: this.checkpoint,
      batches: [...this.batches],
      observedActions,
      bufferedActions: observedActions - (this.batches.at(-1)?.input.actions.length ?? 0),
    };
  }

  private async commit(checkpoint: GoalRunCheckpoint): Promise<void> {
    await writeJson(join(this.options.directory, 'checkpoint.json'), checkpoint);
    this.checkpoint = checkpoint;
  }

  private async batch(
    record: Omit<GoalBatchRecord, 'directory' | 'observed'>,
    events: readonly TraceEvent[],
    repair?: GoalRunBatch,
  ): Promise<void> {
    const { options } = this;
    const index = this.batches.length - (repair ? 1 : 0);
    const previous = this.batches[index - 1];
    const actions = groupActions(events);
    const directoryName = 'batch-' + String(index + 1).padStart(2, '0') + '-' + randomUUID();
    const directory = join(options.directory, directoryName);
    await mkdir(directory);
    const input: BatchInput = {
      events,
      actions,
      ...(this.checkpoint.inputHash ? { inputHash: this.checkpoint.inputHash } : {}),
      ...(this.checkpoint.cursor ? { cursor: this.checkpoint.cursor } : {}),
    };
    await writeJson(join(directory, 'input.json'), input);
    const models = options.models(directory, actions, events);
    const context: SessionStageContext = {
      ...options.context,
      runId: this.checkpoint.runId,
      sessionId: actions[0]!.sessionId,
      revision: index + 1,
      signal: AbortSignal.any([options.context.signal, AbortSignal.timeout(3_600_000)]),
    };
    let result: GoalBatchResult;
    let naming: NamingResult | undefined;
    try {
      result = await analyzeGoalBatch(actions, events, context, {
        k: index + 1,
        from: record.from,
        last: record.last,
        updatedActions: record.updatedActions,
        labeler: models.labeler,
        ...(previous ? { previous: { state: previous.result.state } } : {}),
        async onView(view) {
          await writeText(join(directory, 'batch.md'), view);
        },
        async onRound(round, dump) {
          await writeJson(join(directory, 'round-' + (round.round + 1) + '.json'), {
            ...round,
            ...dump,
          });
        },
      });
      if (models.namer)
        naming = await nameBatch(
          previous?.result.state.labels,
          result.state.labels,
          previous?.display ?? emptyDisplay(),
          models.namer,
          context,
        );
    } finally {
      await models.close();
    }
    const display = naming?.display ?? previous?.display ?? emptyDisplay();
    const committed = {
      ...record,
      observed: repair?.record.observed ?? this.checkpoint.observed,
      directory: directoryName,
    };
    if (naming?.tree) await writeText(join(directory, 'tree.md'), naming.tree);
    for (const [name, value] of Object.entries({
      result,
      snapshot: result.snapshot,
      labels: result.state.labels,
      state: result.state.progress,
      changes: result.changes,
      ops: result.rounds.map((r) => ({ round: r.round, ops: r.ops, errors: r.opErrors })),
      diff: result.diff,
      display,
      ...(naming ? { 'names.meta': { ...naming, display: undefined, tree: undefined } } : {}),
      check: {
        ...record,
        accepted: result.accepted,
        issues: result.issues,
        warnings: result.warnings,
        userTurns: result.userTurns,
        rounds: result.rounds.map((r) => ({ ...r, ops: r.ops.length })),
      },
    }))
      await writeJson(join(directory, name + '.json'), value);
    const records = [...this.checkpoint.records.slice(0, index), committed];
    await this.commit({ ...this.checkpoint, records, finished: record.last });
    this.batches.splice(index, this.batches.length - index, {
      record: committed,
      input,
      result,
      display,
    });
    await options.onUpdate(this.view);
  }

  private async analyze(finished: boolean): Promise<void> {
    for (;;) {
      this.options.context.signal.throwIfAborted();
      const observed = this.checkpoint.events.slice(0, this.checkpoint.observed);
      const actions = groupActions(observed);
      const previous = this.batches.at(-1);
      const count = previous?.input.actions.length ?? 0;
      if (previous?.input.actions.some((a, i) => a.id !== actions[i]?.id))
        throw new Error('Previously analyzed action identities changed');
      const range = goalBatches(actions.slice(count), 8, 14, finished)[0];
      const to = range ? count + range.to : count;
      const boundary = actions[to]?.id;
      const included = new Set(actions.slice(0, to).flatMap((a) => a.eventIds));
      const boundaryIndex = boundary
        ? observed.findIndex((e) => e.id === boundary)
        : observed.length;
      const events = observed.filter((e, i) => i < boundaryIndex || included.has(e.id));
      const prefix = groupActions(events);
      const updatedActions =
        previous?.input.actions.flatMap((a, i) =>
          isDeepStrictEqual(a, prefix[i]) ? [] : [i + 1],
        ) ?? [];
      const last = finished && to === actions.length;
      if (
        !range &&
        !updatedActions.length &&
        (!last || this.checkpoint.finished || !actions.length)
      )
        break;
      if (prefix.length !== to) throw new Error('Unstable action boundary');
      await this.batch({ from: count + 1, to, last, updatedActions }, events);
    }
    const final = this.batches.at(-1);
    // The final tree feeds presentation: an unaccepted last batch is relabeled once per invocation.
    if (this.checkpoint.finished && final && !final.result.accepted && !this.redone) {
      this.redone = true;
      await this.batch(final.record, final.input.events, final);
    }
    if (finished && !groupActions(this.checkpoint.events).length && !this.checkpoint.finished)
      await this.commit({ ...this.checkpoint, finished: true });
  }

  async update(finished = false): Promise<GoalRunView> {
    try {
      const source = this.options.format === 'claude-code' ? claudeCodeSource : codexSource;
      for await (const read of source.read(
        { uri: pathToFileURL(this.options.input).href, locator: 'file' },
        this.options.context,
        this.checkpoint.cursor,
      )) {
        if (!read.cursor) throw new Error('Source did not return a checkpoint cursor');
        if (finished && read.pendingRecord)
          throw new Error('Cannot finish with an incomplete trailing record');
        const events = [...this.checkpoint.events];
        const ids = new Map(events.map((e) => [e.id, e]));
        for (const event of read.events) {
          const existing = ids.get(event.id);
          if (existing) {
            // Native logs may repeat a record at a different source location.
            if (
              !isDeepStrictEqual(
                { ...existing, source: undefined },
                { ...event, source: undefined },
              )
            )
              throw new Error('Conflicting repeated event: ' + event.id);
            continue;
          }
          events.push(event);
          ids.set(event.id, event);
        }
        if (new Set(events.map((e) => e.sessionId)).size > 1)
          throw new Error('analyze-goals requires exactly one session');
        if (
          read.cursor !== this.checkpoint.cursor ||
          read.pendingRecord !== this.checkpoint.pendingRecord
        )
          await this.commit({
            ...this.checkpoint,
            events,
            cursor: read.cursor,
            ...(read.inputHash ? { inputHash: read.inputHash } : {}),
            pendingRecord: read.pendingRecord ?? false,
            finished: events.length === this.checkpoint.events.length && this.checkpoint.finished,
          });
        while (this.checkpoint.observed < this.checkpoint.events.length) {
          this.checkpoint = { ...this.checkpoint, observed: this.checkpoint.observed + 1 };
          await this.analyze(false);
        }
        await this.analyze(finished && read.complete);
        await this.commit(this.checkpoint);
      }
      await this.options.onUpdate(this.view);
      return this.view;
    } catch (error) {
      this.checkpoint = JSON.parse(
        await readFile(join(this.options.directory, 'checkpoint.json'), 'utf8'),
      ) as GoalRunCheckpoint;
      throw error;
    }
  }
}
