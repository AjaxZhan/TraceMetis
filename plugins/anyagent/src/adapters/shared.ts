import type { ModelChoice } from '../core/types.js';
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
export function checkOptions(options: Record<string, unknown>, allowed: string[]): void {
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new AnyAgentError(
      'UNSUPPORTED_OPTION',
      `Unsupported backend option(s): ${unknown.join(', ')}`,
    );
}
