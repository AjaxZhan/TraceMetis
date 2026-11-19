import type { JsonValue, SchemaVersion, SourceRef } from './common.js';

export type TraceEventKind =
  | 'user-message'
  | 'assistant-message'
  /** Model reasoning recorded in the log. Stages see it only through artifacts that keep it. */
  | 'reasoning'
  | 'tool-call'
  | 'tool-result'
  | 'agent-spawned'
  | 'agent-finished'
  | 'unknown';

/**
 * Immutable source observation. Events belong to an agent within a session; one analysis may
 * combine sessions from several sources, so IDs must stay unique and stable across all of them.
 */
export interface TraceEvent {
  readonly schemaVersion: SchemaVersion;
  /** Unique across sessions and sources, for example `<sessionId>/<native event ID>`. */
  readonly id: string;
  /**
   * Unique across sources, for example `<format>:<native session ID>`. A source that stores one
   * session in several files, such as separate child-agent logs, gives them one session ID.
   */
  readonly sessionId: string;
  /** Unique within its session. */
  readonly agentId: string;
  readonly kind: TraceEventKind;
  readonly source: SourceRef;
  readonly timestamp?: string;
  readonly turnId?: string;
  readonly parentEventId?: string;
  readonly toolCallId?: string;
  readonly text?: string;
  readonly payload?: JsonValue;
}

export type ActionKind = 'user' | 'assistant' | 'tool' | 'agent';

/**
 * A replaceable projection over events; never a replacement for them. All events of an
 * action share one session, agent and turn. `id` equals the first event ID, so appending
 * events to an action or splitting off its tail never renames the action.
 */
export interface Action {
  readonly id: string;
  readonly eventIds: readonly string[];
  readonly kind: ActionKind;
  readonly sessionId: string;
  readonly agentId: string;
  readonly turnId?: string;
  readonly startedAt?: string;
  readonly description: string;
  /** Calls of the action whose results reported an error. */
  readonly errors?: number;
}

export interface TraceBatch {
  /** Digest of the bytes covered by the cursor, when the source is a file. */
  readonly inputHash?: string;
  /** A trailing record is incomplete at this bounded read's input boundary. */
  readonly pendingRecord?: boolean;
  /** First absolute working directory reported by the trajectory, when available. */
  readonly sourceDirectory?: string;
  readonly events: readonly TraceEvent[];
  /** Opaque reader position, persisted only after a successful application commit. */
  readonly cursor?: string;
  /**
   * The bounded read has reached its captured input boundary, not that the agent finished.
   * True only on the final batch (possibly empty); later calls can read newly arrived events.
   */
  readonly complete: boolean;
}
