import type { AdapterContext, Effect, ModelChoice } from '../core/types.js';
import { AnyAgentError, object, string } from '../core/errors.js';
/**
 * Reads SDK model rows whose field names differ by vendor and version. Rows without an id are
 * dropped, and so are repeated ids.
 */
export function modelChoices(
  rows: unknown,
  read: (row: Record<string, unknown>) => {
    id: unknown;
    name?: unknown;
    description?: unknown;
    isDefault?: unknown;
  },
): ModelChoice[] {
  const seen = new Set<string>();
  const choices: ModelChoice[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const fields = read(object(row));
    const id = string(fields.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = string(fields.name).trim();
    const description = string(fields.description).trim();
    choices.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(description ? { description } : {}),
      ...(fields.isDefault === true ? { isDefault: true } : {}),
    });
  }
  return choices;
}
/** A prompt for an SDK session that never sends a message, so no turn starts. */
export function silentPrompt(): { prompt: AsyncIterable<never>; end(): void } {
  let end = () => {};
  const done = new Promise<void>((resolve) => (end = resolve));
  return {
    prompt: {
      [Symbol.asyncIterator]: () => ({
        next: () => done.then(() => ({ done: true as const, value: undefined })),
      }),
    },
    end,
  };
}
export function nativeEffect(name: string): Effect {
  if (/^(Read|Glob|Grep|LS|WebSearch|WebFetch|read|glob|grep|ls)$/i.test(name)) return 'read';
  if (/bash|shell|command|exec/i.test(name)) return 'execute';
  return 'write';
}
export function ownedMcpTool(name: string): boolean {
  return name.startsWith('mcp__anyagent__');
}
export function checkOptions(options: Record<string, unknown>, allowed: string[]): void {
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new AnyAgentError(
      'UNSUPPORTED_OPTION',
      `Unsupported backend option(s): ${unknown.join(', ')}`,
    );
}
export async function askQuestions(
  context: AdapterContext,
  input: unknown,
): Promise<Record<string, string[]>> {
  const raw = object(input);
  const questions = Array.isArray(raw.questions) ? raw.questions.map(object) : [];
  const interaction = {
    kind: 'input' as const,
    title: 'Agent needs your input',
    questions: questions.map((q, i) => ({
      id: string(q.id) || string(q.question) || String(i),
      prompt: string(q.question) || string(q.prompt),
      options: Array.isArray(q.options)
        ? q.options.map((o) => (typeof o === 'string' ? o : string(object(o).label)))
        : undefined,
      multiple: q.multiSelect === true,
    })),
  };
  if (!interaction.questions.length)
    throw new AnyAgentError('INVALID_INTERACTION', 'Backend supplied no questions.');
  const reply = await context.interact(interaction);
  return 'answers' in reply ? reply.answers : {};
}
