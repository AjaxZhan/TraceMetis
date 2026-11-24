/** `status` is 0 when the service did not answer at all. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * How the page reaches the service: `offline` when nothing answers (stopped, or the network is
 * gone); `unauthorized` when it answers but no longer accepts this page's access token, as after
 * `tracemetis serve --rotate-token`.
 */
export type Connection = 'open' | 'offline' | 'unauthorized';

export const OFFLINE_MESSAGE = 'The TraceMetis service is not reachable';

const deniedListeners = new Set<() => void>();

/** Calls `listener` whenever the service turns down this page's access token. */
export function onUnauthorized(listener: () => void): () => void {
  deniedListeners.add(listener);
  return () => deniedListeners.delete(listener);
}

const denied = () => {
  for (const listener of deniedListeners) listener();
};

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(OFFLINE_MESSAGE, 0);
  }
  const text = await response.text();
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : undefined;
  } catch {
    value = undefined;
  }
  if (!response.ok) {
    if (response.status === 401) denied();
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

/** Asks the service whether it answers and still accepts this page. */
export async function probe(): Promise<Connection> {
  try {
    const response = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) {
      denied();
      return 'unauthorized';
    }
    return 'open';
  } catch {
    return 'offline';
  }
}

/** Server-sent events with reconnection. Returns a function that closes the stream. */
export function listen<T>(
  path: string,
  onMessage: (message: T) => void,
  onConnection?: (connection: Connection) => void,
): () => void {
  let source: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const open = () => {
    source = new EventSource(path);
    source.onopen = () => onConnection?.('open');
    source.onmessage = (event: MessageEvent<string>) => {
      try {
        onMessage(JSON.parse(event.data) as T);
      } catch (error) {
        console.error(error);
      }
    };
    source.onerror = () => {
      // The browser retries on its own after a network error; an HTTP error closes the stream
      // and says nothing of its status, so ask the service what went wrong.
      if (source?.readyState !== EventSource.CLOSED) {
        onConnection?.('offline');
        return;
      }
      source.close();
      if (closed) return;
      void probe().then((connection) => {
        if (closed) return;
        onConnection?.(connection);
        timer = setTimeout(open, connection === 'unauthorized' ? 5000 : 3000);
      });
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    source?.close();
  };
}
