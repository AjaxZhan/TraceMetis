import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  EventData,
  Interaction,
  InteractionReply,
  RunResult,
  RunStatus,
} from './types.js';
import { AnyAgentError } from './errors.js';

export class AgentRun {
  readonly id = randomUUID();
  readonly controller = new AbortController();
  status: RunStatus = 'running';
  private journal: AgentEvent[] = [];
  private wakeups = new Set<() => void>();
  private pending = new Map<
    string,
    { interaction: Interaction; resolve: (reply: InteractionReply) => void; cleanup: () => void }
  >();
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
  get interactions(): Array<{ requestId: string; interaction: Interaction }> {
    return [...this.pending].map(([requestId, p]) => ({ requestId, interaction: p.interaction }));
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
  async interact(interaction: Interaction): Promise<InteractionReply> {
    this.signal.throwIfAborted();
    const requestId = randomUUID();
    this.status = 'waiting';
    const answer = new Promise<InteractionReply>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(requestId);
        this.emit({ type: 'interaction.resolved', requestId });
        reject(this.signal.reason);
      };
      this.signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, {
        interaction,
        resolve,
        cleanup: () => this.signal.removeEventListener('abort', onAbort),
      });
    });
    this.emit({ type: 'interaction.requested', requestId, interaction });
    try {
      return await answer;
    } finally {
      if (!this.finished) this.status = this.pending.size ? 'waiting' : 'running';
    }
  }
  respond(requestId: string, reply: InteractionReply): void {
    const item = this.pending.get(requestId);
    if (!item)
      throw new AnyAgentError(
        'STALE_INTERACTION',
        'This interaction has already been answered or cancelled.',
      );
    if (
      item.interaction.kind === 'approval' &&
      (!('approved' in reply) || typeof reply.approved !== 'boolean')
    ) {
      throw new AnyAgentError('INVALID_REPLY', 'Expected an approval decision.');
    }
    if (
      item.interaction.kind === 'input' &&
      (!('answers' in reply) ||
        !reply.answers ||
        typeof reply.answers !== 'object' ||
        Object.values(reply.answers).some(
          (v) => !Array.isArray(v) || v.some((s) => typeof s !== 'string'),
        ))
    ) {
      throw new AnyAgentError('INVALID_REPLY', 'Expected answers as arrays of strings.');
    }
    item.cleanup();
    this.pending.delete(requestId);
    this.emit({ type: 'interaction.resolved', requestId });
    item.resolve(reply);
  }
  finish(result: RunResult): void {
    this.status = result.status;
    this.finished = true;
    this.resolveResult(result);
    for (const wake of this.wakeups) wake();
    this.wakeups.clear();
  }
}
