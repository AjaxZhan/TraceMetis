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
    supportedEfforts?: unknown;
    defaultEffort?: unknown;
    effortEmbedded?: unknown;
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
    const defaultEffort = string(fields.defaultEffort).trim();
    let supportedEfforts: string[] | undefined;
    if (Array.isArray(fields.supportedEfforts)) {
      const seenEfforts = new Set<string>();
      supportedEfforts = [];
      for (const item of fields.supportedEfforts) {
        const raw =
          typeof item === 'string'
            ? item
            : string(object(item).reasoningEffort ?? object(item).effort);
        const level = raw.trim();
        if (level && !seenEfforts.has(level)) {
          seenEfforts.add(level);
          supportedEfforts.push(level);
        }
      }
    }
    choices.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(description ? { description } : {}),
      ...(fields.isDefault === true ? { isDefault: true } : {}),
      ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(fields.effortEmbedded === true ? { effortEmbedded: true } : {}),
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

/** Finds the model entry matching the resolved or requested model, falling back to the default model only when none was requested. */
export function matchModelChoice(
  models: readonly ModelChoice[] | undefined,
  startedModel: string | undefined,
  requestedModel: string | undefined,
): ModelChoice | undefined {
  if (!models?.length) return undefined;
  const started = startedModel?.trim();
  if (started) {
    const exact = models.find((m) => m.id === started);
    if (exact) return exact;
  }
  const requested = requestedModel?.trim();
  if (requested) return models.find((m) => m.id === requested);
  return models.find((m) => m.isDefault) ?? (models.length === 1 ? models[0] : undefined);
}

/**
 * Picks an effort compatible with `model`'s discovered capabilities: keeps `requestedEffort` when
 * supported (or when the model advertises no effort list), otherwise falls back to `fallbackEffort`
 * or the model's supported default, or omits effort when neither is supported.
 */
export function resolveModelEffort(
  requestedEffort: string | undefined,
  model: ModelChoice | undefined,
  fallbackEffort?: string | undefined,
): string | undefined {
  const requested = requestedEffort?.trim();
  if (!requested) return undefined;
  const supported = model?.supportedEfforts;
  if (supported === undefined) return requested;
  if (!supported.length) return undefined;
  if (supported.includes(requested)) return requested;
  const fallback = fallbackEffort?.trim();
  if (fallback && supported.includes(fallback)) return fallback;
  if (model?.defaultEffort && supported.includes(model.defaultEffort)) return model.defaultEffort;
  return undefined;
}
