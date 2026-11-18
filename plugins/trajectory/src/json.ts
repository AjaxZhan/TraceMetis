import type { JsonValue } from '@tracemetis/core';

export type JsonObject = { readonly [key: string]: JsonValue };

export function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** JSONL is the validation boundary. Only print a location if a record is invalid. */
export function record(value: unknown): JsonObject {
  if (!object(value)) throw new Error('Expected a JSON object');
  return value;
}

/** Tool arguments arrive as a JSON string; keep the text when it does not parse. */
export function toolArguments(value: JsonValue | undefined): JsonValue {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

export function contentText(content: JsonValue | undefined): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const lines = content
    .filter(object)
    .flatMap((block) => (typeof block.text === 'string' ? [block.text] : []));
  return lines.length ? lines.join('\n') : undefined;
}
