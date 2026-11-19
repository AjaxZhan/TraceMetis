import type { AdapterContext, Effect } from '../core/types.js';
import { AnyAgentError, object, string } from '../core/errors.js';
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
