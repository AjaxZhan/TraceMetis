export interface RunBudget {
  readonly maxModelCalls: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxRepairRounds: number;
}

/** Cancellation for work outside an analysis run, such as discovering traces. */
export interface OperationContext {
  readonly signal: AbortSignal;
}

/** Passed explicitly; budget accounting belongs to the future runner. */
export interface RunContext extends OperationContext {
  readonly runId: string;
  readonly budget: RunBudget;
}

export interface StageContext extends RunContext {
  /**
   * Proposed checkpoint revision: (request.baseRevision ?? 0) + 1. Newly produced snapshots
   * use this value; it is not committed until all required outputs pass checks and are stored.
   */
  readonly revision: number;
  /** Language for reader-facing text produced by the stage. */
  readonly locale: string;
}

export interface SessionStageContext extends StageContext {
  /** Session-scoped stages derive goal and constraint IDs from it, keeping them unique. */
  readonly sessionId: string;
}
