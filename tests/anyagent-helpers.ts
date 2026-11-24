import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { AdapterContext, AgentAdapter, AgentEvent, AgentRun } from '@tracemetis/anyagent';
export async function temporary(t: TestContext, cleanupRetries = 0): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'anyagent-test-'));
  t.after(() =>
    rm(path, { recursive: true, force: true, maxRetries: cleanupRetries, retryDelay: 100 }),
  );
  return path;
}
/** A backend that answers from a script and keeps the prompts it saw in the session state. */
export class ScriptedAdapter implements AgentAdapter {
  readonly id = 'scripted';
  readonly capabilities = { resume: true, cancellation: true, textStreaming: true };
  /** Each turn's prompt with the earlier prompts of its session. */
  turns: Array<{ prompt: string; history: string[] }> = [];
  private readonly answer: (context: AdapterContext) => string | Promise<string>;
  constructor(answer: (context: AdapterContext) => string | Promise<string> = () => 'Done') {
    this.answer = answer;
  }
  async run(context: AdapterContext) {
    const history = Array.isArray(context.state.history) ? context.state.history.map(String) : [];
    this.turns.push({ prompt: context.prompt, history });
    context.setState({ history: [...history, context.prompt] });
    const output = await this.answer(context);
    context.emit({ type: 'message.completed', text: output });
    return { output };
  }
}
export async function collect(run: AgentRun): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run.events()) events.push(event);
  return events;
}
