import type { AnalysisData, AnalysisEvent, ServiceEvent } from '../shared/protocol.js';
import type { Connection } from './api.js';
import type { FromStreams, ToStreams } from './streams.js';

/*
 * One connection per event stream for every page of the service in this browser. A browser
 * opens at most six connections to a server; each page's streams would otherwise hold one or
 * two of them for as long as it is open, and the requests of every page wait for the rest.
 */

/** What a page that joins a stream late needs to catch up. */
interface Memory {
  take(message: unknown): void;
  replay(): unknown[];
}

/** `/api/events` opens with the whole state; every later event replaces one part of it. */
function serviceMemory(): Memory {
  let state: ServiceEvent | undefined;
  const parts = new Map<string, ServiceEvent>();
  return {
    take(message) {
      const event = message as ServiceEvent;
      if (event.type === 'state') {
        state = event;
        parts.clear();
      } else if (event.type !== 'config') parts.set(event.type, event);
    },
    replay: () => (state ? [state, ...parts.values()] : []),
  };
}

/** An analysis stream opens with `init`; later events keep a prefix and append, or replace. */
function analysisMemory(): Memory {
  let data: AnalysisData | undefined;
  return {
    take(message) {
      const event = message as AnalysisEvent;
      if (event.type === 'init') {
        data = event.data;
        return;
      }
      if (!data) return;
      switch (event.type) {
        case 'frames':
          data = { ...data, frames: [...data.frames.slice(0, event.from), ...event.frames] };
          return;
        case 'actions':
          data = { ...data, actions: [...data.actions.slice(0, event.from), ...event.actions] };
          return;
        case 'summary':
          data = { ...data, summary: event.summary };
          return;
        case 'presentation':
          data = {
            ...data,
            presentation: event.presentation,
            pendingDetails: event.pendingDetails ?? [],
            skippedDetails: event.skippedDetails ?? [],
          };
          return;
        case 'subagents':
          data = { ...data, subagents: event.subagents };
          return;
      }
    },
    replay: () => (data ? [{ type: 'init', data } satisfies AnalysisEvent] : []),
  };
}

const memoryFor = (path: string): Memory =>
  path === '/api/events'
    ? serviceMemory()
    : path.endsWith('/stream')
      ? analysisMemory()
      : { take() {}, replay: () => [] };

interface Listener {
  readonly port: MessagePort;
  readonly id: number;
}

interface Feed {
  readonly path: string;
  readonly listeners: Set<Listener>;
  readonly memory: Memory;
  source?: EventSource | undefined;
  connection?: Connection | undefined;
  /** Reconnects after a failure, or closes the stream a while after its last listener left. */
  timer?: ReturnType<typeof setTimeout> | undefined;
}

interface Page {
  readonly listeners: Map<number, { listener: Listener; feed: Feed }>;
  seen: number;
}

/** A page's streams outlive a reload or a move to another page by this long. */
const LINGER_MS = 5_000;
/** Pages ping every 30 seconds; a background tab's timers may run only once a minute. */
const SILENT_MS = 180_000;

const feeds = new Map<string, Feed>();
const pages = new Map<MessagePort, Page>();

async function probe(): Promise<Connection> {
  try {
    const response = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
    return response.status === 401 ? 'unauthorized' : 'open';
  } catch {
    return 'offline';
  }
}

function send(listener: Listener, message: FromStreams) {
  listener.port.postMessage(message);
}

function tell(feed: Feed, connection: Connection) {
  feed.connection = connection;
  for (const listener of feed.listeners)
    send(listener, { type: 'connection', id: listener.id, connection });
}

function open(feed: Feed) {
  const source = new EventSource(feed.path);
  feed.source = source;
  source.onopen = () => tell(feed, 'open');
  source.onmessage = (event: MessageEvent<string>) => {
    try {
      feed.memory.take(JSON.parse(event.data));
    } catch {
      // The pages report what they cannot read.
    }
    for (const listener of feed.listeners)
      send(listener, { type: 'message', id: listener.id, text: event.data });
  };
  source.onerror = () => {
    // The browser retries on its own after a network error; an HTTP error closes the stream
    // and says nothing of its status, so ask the service what went wrong.
    if (source.readyState !== EventSource.CLOSED) return tell(feed, 'offline');
    source.close();
    feed.source = undefined;
    void probe().then((connection) => {
      if (feeds.get(feed.path) !== feed || !feed.listeners.size) return;
      tell(feed, connection);
      feed.timer = setTimeout(() => open(feed), connection === 'unauthorized' ? 5000 : 3000);
    });
  };
}

function join(port: MessagePort, page: Page, id: number, path: string) {
  leave(page, id);
  let feed = feeds.get(path);
  if (!feed) {
    feed = { path, listeners: new Set(), memory: memoryFor(path) };
    feeds.set(path, feed);
    open(feed);
  } else if (!feed.listeners.size) {
    clearTimeout(feed.timer);
    feed.timer = undefined;
    if (!feed.source) open(feed);
  }
  const listener = { port, id };
  feed.listeners.add(listener);
  page.listeners.set(id, { listener, feed });
  if (feed.connection) send(listener, { type: 'connection', id, connection: feed.connection });
  for (const message of feed.memory.replay())
    send(listener, { type: 'message', id, text: JSON.stringify(message) });
}

function leave(page: Page, id: number) {
  const joined = page.listeners.get(id);
  if (!joined) return;
  page.listeners.delete(id);
  const { feed, listener } = joined;
  feed.listeners.delete(listener);
  if (feed.listeners.size) return;
  clearTimeout(feed.timer);
  feed.timer = setTimeout(() => {
    if (feed.listeners.size) return;
    feed.source?.close();
    feeds.delete(feed.path);
  }, LINGER_MS);
}

function drop(port: MessagePort) {
  const page = pages.get(port);
  if (!page) return;
  for (const id of [...page.listeners.keys()]) leave(page, id);
  pages.delete(port);
}

function receive(port: MessagePort, message: ToStreams) {
  if (message.type === 'bye') return drop(port);
  let page = pages.get(port);
  if (!page) {
    if (message.type !== 'listen') return port.postMessage({ type: 'gone' } satisfies FromStreams);
    page = { listeners: new Map(), seen: 0 };
    pages.set(port, page);
  }
  page.seen = Date.now();
  if (message.type === 'listen') join(port, page, message.id, message.path);
  else if (message.type === 'close') leave(page, message.id);
}

setInterval(() => {
  const now = Date.now();
  for (const [port, page] of pages) if (now - page.seen > SILENT_MS) drop(port);
}, 60_000);

const scope = self as unknown as { onconnect: ((event: MessageEvent) => void) | null };
scope.onconnect = (event) => {
  const port = event.ports[0]!;
  if (typeof EventSource !== 'function') {
    port.postMessage({ type: 'unsupported' } satisfies FromStreams);
    return;
  }
  port.onmessage = (message: MessageEvent<ToStreams>) => receive(port, message.data);
};
