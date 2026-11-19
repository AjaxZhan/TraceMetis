export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : undefined;
  } catch {
    value = undefined;
  }
  if (!response.ok) {
    const message =
      (value as { error?: { message?: string } } | undefined)?.error?.message ??
      `${response.status} ${response.statusText}`;
    throw new ApiError(message, response.status);
  }
  return value as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
};

/** Server-sent events with reconnection. Returns a function that closes the stream. */
export function listen<T>(
  path: string,
  onMessage: (message: T) => void,
  onConnection?: (connected: boolean) => void,
): () => void {
  let source: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const open = () => {
    source = new EventSource(path);
    source.onopen = () => onConnection?.(true);
    source.onmessage = (event: MessageEvent<string>) => {
      try {
        onMessage(JSON.parse(event.data) as T);
      } catch (error) {
        console.error(error);
      }
    };
    source.onerror = () => {
      onConnection?.(false);
      if (source?.readyState === EventSource.CLOSED && !closed) {
        source.close();
        timer = setTimeout(open, 3000);
      }
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    source?.close();
  };
}
