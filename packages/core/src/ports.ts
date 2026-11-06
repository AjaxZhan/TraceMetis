import type {
  Action,
  ArtifactRef,
  Checkpoint,
  GoalSnapshot,
  JsonValue,
  Presentation,
  SourceRef,
  TraceBatch,
  TraceEvent,
} from '@tracemetis/contracts';
import type { OperationContext, RunContext } from './context.js';

export interface DiscoveryRequest {
  /**
   * URIs of directories the user agreed to have scanned. Without it, the source looks
   * only in the default locations of its format.
   */
  readonly roots?: readonly string[];
}

/** One readable trace, described cheaply enough to list many of them. */
export interface DiscoveredTrace {
  /** Passed unchanged to `read`. The source resolves related files, such as child-agent logs. */
  readonly source: SourceRef;
  /** Short label for the list, such as the project directory or the first user message. */
  readonly title?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  /** Total size of the files behind the trace. */
  readonly sizeBytes?: number;
}

export interface TraceSource {
  /**
   * Lists the traces this source can read, each once. The host calls it only with the
   * user's consent. It reads no more than the listing needs; parsing belongs to `read`.
   * Sources that cannot enumerate their inputs, such as a pipe, omit it.
   */
  discover?(request: DiscoveryRequest, context: OperationContext): AsyncIterable<DiscoveredTrace>;
  read(source: SourceRef, context: RunContext, cursor?: string): AsyncIterable<TraceBatch>;
}

export interface ModelRequest {
  readonly model: string;
  readonly messages: readonly {
    readonly role: 'system' | 'user' | 'assistant';
    readonly content: string;
  }[];
  readonly maxOutputTokens: number;
  readonly responseSchema?: JsonValue;
}

export interface ModelResponse {
  readonly content: string;
  readonly model: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface ModelProvider {
  generate(request: ModelRequest, context: RunContext): Promise<ModelResponse>;
}

/** One session of an export. `presentation.snapshotRevision` equals `snapshot.revision`. */
export interface SessionExport {
  readonly sessionId: string;
  readonly events: readonly TraceEvent[];
  readonly actions: readonly Action[];
  readonly snapshot: GoalSnapshot;
  readonly presentation: Presentation;
}

/** Everything a shareable view needs, grouped by session. */
export interface ExportInput {
  readonly sessions: readonly SessionExport[];
}

export interface Exporter {
  export(input: ExportInput, context: RunContext): Promise<readonly ArtifactRef[]>;
}

export interface ArtifactStore {
  read(ref: ArtifactRef, context: RunContext): Promise<Uint8Array>;
  write(content: Uint8Array, mediaType: string, context: RunContext): Promise<ArtifactRef>;
  loadCheckpoint(runId: string, context: RunContext): Promise<Checkpoint | null>;
  /** Must reject stale writers; expectedRevision=null means create only. */
  commitCheckpoint(
    checkpoint: Checkpoint,
    expectedRevision: number | null,
    context: RunContext,
  ): Promise<void>;
}
