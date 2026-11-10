import type {
  ArtifactRef,
  Checkpoint,
  GoalSnapshot,
  Presentation,
  StageRecord,
  TraceInput,
} from '@tracemetis/contracts';
import type { RunContext } from './context.js';
import type { ArtifactStore, Exporter, TraceSource } from './ports.js';
import type { AnyStage, AnyStageCheck } from './stages.js';

/** The composition root supplies concrete services. Core never discovers plugins. */
export interface PipelineDependencies {
  /** Keyed by plugin ID, which `TraceInput.sourceId` names. */
  readonly sources: ReadonlyMap<string, TraceSource>;
  readonly stages: readonly AnyStage[];
  readonly checks: readonly AnyStageCheck[];
  readonly exporter: Exporter;
  readonly store: ArtifactStore;
}

export interface AnalysisRequest {
  /** One input for a single session; several to analyze related sessions together. */
  readonly inputs: readonly TraceInput[];
  readonly locale: string;
  /**
   * Expected committed revision of `context.runId`; null creates a new analysis. Incremental
   * calls retain the run ID and use its latest checkpoint. Reject stale bases, including null
   * when a checkpoint already exists; never silently rebase a caller's work.
   */
  readonly baseRevision: number | null;
}

export interface SessionResult {
  readonly sessionId: string;
  readonly snapshot: GoalSnapshot;
  readonly presentation: Presentation;
}

export interface AnalysisResult {
  /** Durable checkpoint for these results: newly committed, or the existing one on a no-op. */
  readonly checkpoint: Checkpoint;
  readonly sessions: readonly SessionResult[];
  readonly artifacts: readonly ArtifactRef[];
  /** Includes warnings that remained unresolved when each stage was accepted. */
  readonly stages: readonly StageRecord[];
}

/**
 * Contract only. Each call processes bounded source reads, checks a full next state and commits
 * once. The host invokes it again as new events arrive; it does not wait for the agent to finish.
 * A no-op may return the existing checkpoint and its results without incrementing the revision.
 * Cancellation or failure before commit leaves the previous checkpoint and cursors intact.
 */
export interface AnalysisPipeline {
  run(request: AnalysisRequest, context: RunContext): Promise<AnalysisResult>;
}
