import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type {
  AgentEvent,
  AgentRun,
  InteractionReply,
  ModelChunk,
  ModelProvider,
  ModelRequest,
} from '@tracemetis/anyagent';
export async function temporary(t: TestContext, cleanupRetries = 0): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'anyagent-test-'));
  t.after(() =>
    rm(path, { recursive: true, force: true, maxRetries: cleanupRetries, retryDelay: 100 }),
  );
  return path;
}
export class ScriptedModel implements ModelProvider {
  requests: Array<Omit<ModelRequest, 'signal'>> = [];
  private readonly steps: ModelChunk[][];
  constructor(steps: ModelChunk[][]) {
    this.steps = steps;
  }
  async *stream(request: ModelRequest): AsyncGenerator<ModelChunk> {
    const serializable: Partial<ModelRequest> = { ...request };
    delete serializable.signal;
    this.requests.push(structuredClone(serializable) as Omit<ModelRequest, 'signal'>);
    yield* this.steps.shift() ?? [{ type: 'text', text: 'Done' }];
  }
}
export async function collect(run: AgentRun, reply?: InteractionReply): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run.events()) {
    events.push(event);
    if (event.type === 'interaction.requested' && reply) run.respond(event.requestId, reply);
  }
  return events;
}
