export class AnyAgentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AnyAgentError';
  }
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function aborted(signal: AbortSignal): void {
  signal.throwIfAborted();
}
/** Stop awaiting promptly even if a custom provider ignores AbortSignal. */
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  aborted(signal);
  let listener: () => void = () => {};
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        listener = () => reject(signal.reason ?? new Error('Cancelled'));
        signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
