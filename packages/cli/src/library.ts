import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DiscoveredTrace } from '@tracemetis/runtime';
import {
  claudeCodeRoots,
  claudeCodeSource,
  claudeHead,
  codexHead,
  codexRoots,
  codexSource,
  cursorHead,
  cursorRoots,
  cursorSource,
  workbuddyHead,
  workbuddyRoots,
  workbuddySource,
  type TraceHead,
  type TrajectorySession,
} from '@tracemetis/trajectory';
import {
  AGENT_FORMATS,
  AGENT_NAMES,
  HostError,
  type AgentFormat,
  type ConsentState,
  type ConversionSummary,
  type ScanProgress,
  type SessionCounts,
  type SessionEntry,
} from '@tracemetis/web';
import { writeJson } from './goal-run.js';
import { expandHome } from './paths.js';
import { convertTrajectory, type Conversion } from './trajectory.js';

const sources = {
  'claude-code': claudeCodeSource,
  codex: codexSource,
  cursor: cursorSource,
  workbuddy: workbuddySource,
} as const satisfies Record<AgentFormat, unknown>;
const formats = AGENT_FORMATS;
const defaultRoots = {
  'claude-code': claudeCodeRoots,
  codex: codexRoots,
  cursor: cursorRoots,
  workbuddy: workbuddyRoots,
} as const satisfies Record<AgentFormat, unknown>;
const heads = {
  'claude-code': claudeHead,
  codex: codexHead,
  cursor: cursorHead,
  workbuddy: workbuddyHead,
} as const satisfies Record<AgentFormat, (path: string, signal: AbortSignal) => unknown>;

export interface LibraryOptions {
  readonly workDirectory: string;
  /** Directories to scan per agent instead of each agent's home. */
  readonly roots?: Partial<Record<AgentFormat, readonly string[]>>;
  /** Sessions a scan converts at once, asked when a scan starts; 8 when omitted. */
  readonly concurrency?: () => Promise<number>;
  readonly onChange: (change: 'sessions' | 'scan' | 'consent') => void;
}

/** What a session's log converts to, in log order across the sessions the file holds. */
export interface SessionTrajectory {
  readonly entry: SessionEntry;
  readonly actions: TrajectorySession['actions'];
  readonly events: TrajectorySession['events'];
}

export const sessionId = (format: AgentFormat, path: string) =>
  createHash('sha256')
    .update(format + '\0' + pathToFileURL(path).href)
    .digest('hex')
    .slice(0, 16);

function summarize(conversion: Conversion, sizeBytes: number): ConversionSummary {
  let events = 0,
    actions = 0,
    userMessages = 0,
    characters = 0;
  for (const session of conversion.sessions) {
    events += session.events.length;
    actions += session.actions.length;
    userMessages += session.actions.filter((a) => a.kind === 'user').length;
    // Labeling prompts truncate long tool output; the estimate follows that.
    for (const event of session.events)
      characters += Math.min(
        4000,
        (event.text?.length ?? 0) + (event.payload ? JSON.stringify(event.payload).length : 0),
      );
  }
  return {
    revision: conversion.revision,
    sessions: conversion.sessions.length,
    events,
    actions,
    userMessages,
    characters,
    sizeBytes,
    convertedAt: new Date().toISOString(),
  };
}

function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  delete copy[key];
  return copy as Omit<T, K>;
}

/** Why an entry cannot be analyzed, or undefined when it can. */
export function blocked(entry: SessionEntry): string | undefined {
  if (entry.error) return entry.error;
  if (!entry.conversion) return 'The session has not been converted yet.';
  if (entry.conversion.sessions > 1)
    return 'The file holds several sessions; analyses take one session per file.';
  if (!entry.conversion.actions) return 'The session has no actions to analyze.';
  return undefined;
}

/**
 * The local list of agent sessions. Scanning needs the user's consent; it reads logs on this
 * machine only and stores converted copies in the work directory.
 */
export class SessionLibrary {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly directory: string;
  private progress: ScanProgress = { state: 'idle', found: 0, converted: 0, failed: 0, pending: 0 };
  private consentState: ConsentState = { decided: false, granted: false };
  private job: Promise<void> | undefined;
  private readonly abort = new AbortController();
  private saving: Promise<void> = Promise.resolve();
  private lastProgress = 0;
  private readonly watchers = new Set<(progress: ScanProgress) => void>();
  /** Sessions TraceMetis itself started, such as labelers, run in these directories. */
  private readonly ownDirectories: readonly string[];
  private opened:
    | (Omit<SessionTrajectory, 'entry'> & { readonly id: string; readonly sizeBytes: number })
    | undefined;

  private constructor(private readonly options: LibraryOptions) {
    this.directory = join(options.workDirectory, 'sessions');
    this.ownDirectories = [
      ...new Set([join(options.workDirectory, 'agents'), join(homedir(), '.tracemetis', 'agents')]),
    ];
  }

  static async open(options: LibraryOptions): Promise<SessionLibrary> {
    const library = new SessionLibrary(options);
    await mkdir(library.directory, { recursive: true, mode: 0o700 });
    try {
      const index = JSON.parse(await readFile(join(library.directory, 'index.json'), 'utf8')) as {
        sessions?: SessionEntry[];
      };
      for (const entry of index.sessions ?? []) library.entries.set(entry.id, entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      library.consentState = JSON.parse(
        await readFile(join(library.directory, 'consent.json'), 'utf8'),
      ) as ConsentState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return library;
  }

  get consent(): ConsentState {
    return this.consentState;
  }

  get scanProgress(): ScanProgress {
    return this.progress;
  }

  /** The directories a scan reads, so the consent request can name them exactly. */
  get scanRoots(): Readonly<Record<AgentFormat, readonly string[]>> {
    const roots = (format: AgentFormat) =>
      this.options.roots?.[format]?.map((root) => resolve(root)) ?? defaultRoots[format]();
    return {
      'claude-code': roots('claude-code'),
      codex: roots('codex'),
      cursor: roots('cursor'),
      workbuddy: roots('workbuddy'),
    };
  }

  list(): SessionEntry[] {
    return [...this.entries.values()].sort((a, b) =>
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
    );
  }

  get counts(): SessionCounts {
    const counts: Partial<Record<AgentFormat, number>> = {};
    for (const entry of this.entries.values())
      counts[entry.format] = (counts[entry.format] ?? 0) + 1;
    return counts;
  }

  get(id: string): SessionEntry | undefined {
    return this.entries.get(id);
  }

  async setConsent(granted: boolean): Promise<ConsentState> {
    this.consentState = { decided: true, granted, decidedAt: new Date().toISOString() };
    await writeJson(join(this.directory, 'consent.json'), this.consentState);
    this.options.onChange('consent');
    return this.consentState;
  }

  /** Starts a scan in the background, or returns the one in progress. */
  scan(): ScanProgress {
    if (!this.consentState.granted)
      throw new HostError('Allow scanning first; nothing is read without your consent.', 403);
    this.job ??= this.runScan().finally(() => {
      this.job = undefined;
    });
    return this.progress;
  }

  /** Scans and waits, for the command line. */
  async scanAndWait(onProgress?: (progress: ScanProgress) => void): Promise<ScanProgress> {
    if (onProgress) this.watchers.add(onProgress);
    try {
      this.scan();
      await this.job;
    } finally {
      if (onProgress) this.watchers.delete(onProgress);
    }
    return this.progress;
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.job?.catch(() => {});
    await this.saving;
  }

  private report(progress: Partial<ScanProgress>, force = false) {
    this.progress = { ...this.progress, ...progress };
    const now = Date.now();
    if (force || now - this.lastProgress > 200) {
      this.lastProgress = now;
      this.options.onChange('scan');
      for (const watcher of this.watchers) watcher(this.progress);
    }
  }

  private own(directory: string | undefined): boolean {
    return (
      !!directory &&
      this.ownDirectories.some((d) => directory === d || directory.startsWith(d + sep))
    );
  }

  private save(): Promise<void> {
    const sessions = this.list();
    this.saving = this.saving
      .catch(() => {})
      .then(() => writeJson(join(this.directory, 'index.json'), { version: 1, sessions }));
    return this.saving;
  }

  private async runScan(): Promise<void> {
    const signal = this.abort.signal;
    this.progress = {
      state: 'discovering',
      found: 0,
      converted: 0,
      failed: 0,
      pending: 0,
      startedAt: new Date().toISOString(),
    };
    this.report({}, true);
    try {
      const todo: SessionEntry[] = [];
      let found = 0;
      for (const format of formats) {
        const roots = this.options.roots?.[format]?.map((root) => pathToFileURL(root).href);
        for await (const trace of sources[format].discover!(roots ? { roots } : {}, { signal })) {
          if (this.own(trace.directory)) continue;
          const entry = this.merge(format, trace, 'scan');
          found++;
          if (this.stale(entry)) todo.push(entry);
          this.report({ found, current: entry.title ?? entry.path });
        }
      }
      await this.save();
      this.options.onChange('sessions');
      this.report({ state: 'converting', pending: todo.length }, true);
      let converted = 0,
        failed = 0,
        lastSave = Date.now();
      const queue = [...todo];
      const count = (await this.options.concurrency?.().catch(() => undefined)) ?? 8;
      const worker = async () => {
        for (let entry = queue.shift(); entry; entry = queue.shift()) {
          signal.throwIfAborted();
          this.report({ current: entry.title ?? entry.path });
          const result = (await this.convert(entry, signal)).entry;
          if (result.error) failed++;
          else converted++;
          this.report({ converted, failed });
          if (Date.now() - lastSave > 2000) {
            lastSave = Date.now();
            await this.save();
            this.options.onChange('sessions');
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(count, queue.length) }, worker));
      this.progress = {
        ...without(this.progress, 'current'),
        state: 'done',
        finishedAt: new Date().toISOString(),
      };
    } catch (error) {
      const rest = without(this.progress, 'current');
      this.progress = signal.aborted
        ? { ...rest, state: 'cancelled', finishedAt: new Date().toISOString() }
        : {
            ...rest,
            state: 'failed',
            error: error instanceof Error ? error.message : String(error),
            finishedAt: new Date().toISOString(),
          };
    } finally {
      await this.save();
      this.options.onChange('sessions');
      this.report({}, true);
    }
  }

  /**
   * A changed size means the log grew; the conversion reads only the appended part. A failure
   * is kept only while the size is unchanged, so an unchanged broken log is not retried.
   */
  private stale(entry: SessionEntry): boolean {
    if (entry.error) return false;
    return entry.conversion?.sizeBytes !== entry.sizeBytes;
  }

  private merge(format: AgentFormat, trace: DiscoveredTrace, origin: SessionEntry['origin']) {
    const path = fileURLToPath(trace.source.uri);
    const id = sessionId(format, path);
    const old = this.entries.get(id);
    const entry: SessionEntry = {
      id,
      format,
      path,
      origin: old?.origin ?? origin,
      analyses: old?.analyses ?? [],
      ...(old?.follow ? { follow: true } : {}),
      ...(old?.conversion ? { conversion: old.conversion } : {}),
      ...(old?.error && old.sizeBytes === trace.sizeBytes ? { error: old.error } : {}),
      ...(trace.title ? { title: trace.title } : {}),
      ...(trace.request ? { request: trace.request } : {}),
      ...(trace.directory ? { directory: trace.directory } : {}),
      ...(trace.startedAt ? { startedAt: trace.startedAt } : {}),
      ...(trace.updatedAt ? { updatedAt: trace.updatedAt } : {}),
      ...(trace.sizeBytes !== undefined ? { sizeBytes: trace.sizeBytes } : {}),
      ...(trace.parentSession ? { parentSession: trace.parentSession } : {}),
    };
    this.entries.set(id, entry);
    return entry;
  }

  private async convert(
    entry: SessionEntry,
    signal: AbortSignal,
  ): Promise<{ readonly entry: SessionEntry; readonly conversion?: Conversion }> {
    let result: Pick<SessionEntry, 'conversion' | 'error' | 'sizeBytes'>;
    let conversion: Conversion | undefined;
    try {
      // Measure first: bytes appended during the read are picked up by the next conversion.
      const size = (await stat(entry.path)).size;
      conversion = await convertTrajectory(
        entry.format,
        entry.path,
        this.options.workDirectory,
        signal,
      );
      result = { sizeBytes: size, conversion: summarize(conversion, size) };
    } catch (error) {
      if (signal.aborted) throw error;
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    // A scan may have refreshed the metadata meanwhile; keep it and replace the result.
    const merged: SessionEntry = {
      ...without(this.entries.get(entry.id) ?? entry, 'error'),
      ...result,
    };
    this.entries.set(entry.id, merged);
    return { entry: merged, ...(conversion ? { conversion } : {}) };
  }

  /** Adds one log without scanning anything else; the format is detected when omitted. */
  async import(file: string, format?: AgentFormat): Promise<SessionEntry> {
    const path = resolve(expandHome(file));
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new HostError('No such file: ' + path, 404);
    }
    if (!info.isFile()) throw new HostError('Not a file: ' + path);
    const signal = this.abort.signal;
    let detected: { format: AgentFormat; head: TraceHead } | undefined;
    for (const candidate of format ? [format] : formats) {
      const head = await heads[candidate](path, signal);
      if (head) {
        detected = { format: candidate, head };
        break;
      }
    }
    if (!detected)
      throw new HostError(
        format
          ? `This file is not a ${AGENT_NAMES[format]} session log.`
          : `The file is not a ${Object.values(AGENT_NAMES)
              .join(', ')
              .replace(/, ([^,]+)$/, ' or $1')} session log.`,
      );
    const { head } = detected;
    const entry = this.merge(
      detected.format,
      {
        source: { uri: pathToFileURL(path).href, locator: 'file' },
        ...(head.title ? { title: head.title } : {}),
        ...(head.request ? { request: head.request } : {}),
        ...(head.startedAt ? { startedAt: head.startedAt } : {}),
        ...(head.directory ? { directory: head.directory } : {}),
        ...(head.parentSession ? { parentSession: head.parentSession } : {}),
        updatedAt: info.mtime.toISOString(),
        sizeBytes: info.size,
      },
      'import',
    );
    this.options.onChange('sessions');
    const converted = (await this.convert(entry, signal)).entry;
    await this.save();
    this.options.onChange('sessions');
    return converted;
  }

  /** Converts a session again when its log has grown. */
  async refresh(id: string): Promise<SessionEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const size = (await stat(entry.path).catch(() => undefined))?.size;
    if (size === undefined) return entry;
    if (entry.conversion && entry.conversion.sizeBytes === size) return entry;
    const converted = (await this.convert({ ...entry, sizeBytes: size }, this.abort.signal)).entry;
    if (this.abort.signal.aborted) return converted;
    await this.save();
    this.options.onChange('sessions');
    return converted;
  }

  /**
   * The actions and events a session's log converts to, for reading it before any analysis. A
   * log that has grown is converted again first. The last session read stays in memory, so
   * opening its actions one by one does not read the store again.
   */
  async trajectory(id: string): Promise<SessionTrajectory> {
    let entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const size = (await stat(entry.path).catch(() => undefined))?.size;
    if (size === undefined) throw new HostError('The session log is gone: ' + entry.path, 404);
    const kept = this.opened;
    if (kept?.id === id && kept.sizeBytes === size)
      return { entry, actions: kept.actions, events: kept.events };
    const signal = this.abort.signal;
    let conversion: Conversion | undefined;
    if (entry.conversion?.sizeBytes === size && !entry.error)
      conversion = await convertTrajectory(
        entry.format,
        entry.path,
        this.options.workDirectory,
        signal,
      );
    else {
      ({ entry, conversion } = await this.convert({ ...entry, sizeBytes: size }, signal));
      await this.save();
      this.options.onChange('sessions');
    }
    if (!conversion) throw new HostError(entry.error ?? 'The session could not be converted', 409);
    const actions = conversion.sessions.flatMap((s) => s.actions);
    const events = conversion.sessions.flatMap((s) => s.events);
    this.opened = { id, sizeBytes: size, actions, events };
    return { entry, actions, events };
  }

  async setFollow(id: string, follow: boolean): Promise<SessionEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const next: SessionEntry = follow ? { ...entry, follow: true } : without(entry, 'follow');
    this.entries.set(id, next);
    await this.save();
    this.options.onChange('sessions');
    return next;
  }

  async linkAnalysis(id: string, analysis: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.analyses.includes(analysis)) return;
    this.entries.set(id, { ...entry, analyses: [analysis, ...entry.analyses] });
    await this.save();
    this.options.onChange('sessions');
  }

  async unlinkAnalysis(id: string, analysis: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.analyses.includes(analysis)) return;
    this.entries.set(id, { ...entry, analyses: entry.analyses.filter((a) => a !== analysis) });
    await this.save();
    this.options.onChange('sessions');
  }
}
