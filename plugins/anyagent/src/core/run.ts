import { randomUUID } from 'node:crypto';
import type { AgentEvent, EventData, RunResult, RunStatus } from './types.js';
import { AnyAgentError } from './errors.js';

export class AgentRun {
  readonly id = randomUUID();
  readonly controller = new AbortController();
  status: RunStatus = 'running';
  private journal: AgentEvent[] = [];
  private wakeups = new Set<() => void>();
  private finished = false;
  private resolveResult!: (result: RunResult) => void;
  private completion = new Promise<RunResult>((resolve) => {
    this.resolveResult = resolve;
  });
  constructor(
    readonly sessionId: string,
    private onEvent: (event: AgentEvent) => void,
  ) {}
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  emit(data: EventData): void {
    if (this.finished) return;
    const event = this.makeEvent(data);
    this.onEvent(event);
    this.publish(event);
  }
  private makeEvent(data: EventData): AgentEvent {
    return {
      ...data,
      version: 1 as const,
      id: randomUUID(),
      sequence: this.journal.length,
      timestamp: new Date().toISOString(),
      sessionId: this.sessionId,
      runId: this.id,
    };
  }
  private publish(event: AgentEvent): void {
    this.journal.push(event);
    for (const wake of this.wakeups) wake();
    this.wakeups.clear();
  }
  /** Commit terminal status before observers can treat the run as successful. */
  async commitTerminal(
    data: EventData,
    persist: (event: AgentEvent) => Promise<void>,
  ): Promise<void> {
    const event = this.makeEvent(data);
    await persist(event);
    this.publish(event);
  }
  async *events(after = -1, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    let position = after + 1;
    while (true) {
      if (signal?.aborted) return;
      while (position < this.journal.length) yield this.journal[position++]!;
      if (this.finished) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal?.removeEventListener('abort', wake);
          this.wakeups.delete(wake);
          resolve();
        };
        this.wakeups.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
        if (signal?.aborted) wake();
      });
    }
  }
  result(): Promise<RunResult> {
    return this.completion;
  }
  cancel(): { status: 'requested' | 'already_terminal' } {
    if (this.finished) return { status: 'already_terminal' };
    this.controller.abort(new AnyAgentError('CANCELLED', 'Run cancelled.'));
    return { status: 'requested' };
  }
  finish(result: RunResult): void {
    this.status = result.status;
    this.finished = true;
    this.resolveResult(result);
    for (const wake of this.wakeups) wake();
    this.wakeups.clear();
  }
}
