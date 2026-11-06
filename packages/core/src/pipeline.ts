import type {
  ArtifactRef,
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
}

export interface SessionResult {
  readonly sessionId: string;
  readonly snapshot: GoalSnapshot;
  readonly presentation: Presentation;
}

export interface AnalysisResult {
  readonly sessions: readonly SessionResult[];
  readonly artifacts: readonly ArtifactRef[];
  /** Includes warnings that remained unresolved when each stage was accepted. */
  readonly stages: readonly StageRecord[];
}

/** Contract only. Stage scheduling, validation and durable commits are not implemented. */
export interface AnalysisPipeline {
  run(request: AnalysisRequest, context: RunContext): Promise<AnalysisResult>;
}
