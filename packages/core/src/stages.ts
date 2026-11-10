import type {
  Action,
  GoalSnapshot,
  Presentation,
  ReportedIssue,
  TraceEvent,
  ValidationIssue,
} from '@tracemetis/contracts';
import type { SessionStageContext, StageContext } from './context.js';

/**
 * Artifacts with one value per session. `trace.events` comes from the sources, partitioned by
 * `TraceEvent.sessionId`; every other key has exactly one producing stage. Plugins add keys by
 * augmenting this interface in `@tracemetis/core`.
 */
export interface SessionArtifactTypes {
  'trace.events': readonly TraceEvent[];
  'trace.actions': readonly Action[];
  'analysis.snapshot': GoalSnapshot;
  'analysis.presentation': Presentation;
}

/**
 * Artifacts with one value for all sessions of an analysis, such as relations between sessions.
 * Plugins add keys by augmenting this interface; a key must not also be a session artifact.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- an augmentation target
export interface CollectionArtifactTypes {}

export type SessionArtifactKey = keyof SessionArtifactTypes & string;
export type CollectionArtifactKey = keyof CollectionArtifactTypes & string;
export type ArtifactKey = SessionArtifactKey | CollectionArtifactKey;

/** One session's value of each declared artifact, and nothing else. */
export type SessionInputs<R extends SessionArtifactKey> = {
  readonly [K in R]: SessionArtifactTypes[K];
};

/** Each declared artifact; session artifacts arrive keyed by session ID. */
export type CollectionInputs<R extends ArtifactKey> = {
  readonly [K in R]: K extends SessionArtifactKey
    ? ReadonlyMap<string, SessionArtifactTypes[K]>
    : K extends CollectionArtifactKey
      ? CollectionArtifactTypes[K]
      : never;
};

export interface StageRequest<I, O> {
  readonly inputs: I;
  /**
   * This stage's output bound in the base checkpoint, for the same session when session-scoped.
   * It may have been produced in an older revision and reused. Absent on the first run, for a
   * new session or a new artifact. Use it to preserve node identities; do not mutate it.
   */
  readonly previous?: O;
}

export interface RepairRequest<I, O> extends StageRequest<I, O> {
  readonly rejected: O;
  readonly issues: readonly ReportedIssue[];
  /** 1 for the first repair; bounded by `RunBudget.maxRepairRounds`. */
  readonly round: number;
}

export interface StageIdentity {
  readonly id: string;
  /** Changes whenever the algorithm or prompt changes, independently of the package version. */
  readonly version: string;
  /** Deterministic work is a pure function of its inputs and never calls a model. */
  readonly execution: 'deterministic' | 'model';
}

/**
 * One step of analysis, run once per session with only that session's artifacts. Each
 * session's output is reused until that session's inputs change, so adding a session never
 * reruns the others.
 */
export interface SessionStage<
  R extends SessionArtifactKey,
  W extends SessionArtifactKey,
> extends StageIdentity {
  readonly scope: 'session';
  readonly reads: readonly R[];
  readonly writes: W;
  run(
    request: StageRequest<SessionInputs<R>, SessionArtifactTypes[W]>,
    context: SessionStageContext,
  ): Promise<SessionArtifactTypes[W]>;
  /** Revises a rejected output from reported issues. Without it, any error rejects the stage. */
  repair?(
    request: RepairRequest<SessionInputs<R>, SessionArtifactTypes[W]>,
    context: SessionStageContext,
  ): Promise<SessionArtifactTypes[W]>;
}

/** One step of analysis over all sessions, such as relating goals across sessions. */
export interface CollectionStage<
  R extends ArtifactKey,
  W extends CollectionArtifactKey,
> extends StageIdentity {
  readonly scope: 'collection';
  readonly reads: readonly R[];
  readonly writes: W;
  run(
    request: StageRequest<CollectionInputs<R>, CollectionArtifactTypes[W]>,
    context: StageContext,
  ): Promise<CollectionArtifactTypes[W]>;
  repair?(
    request: RepairRequest<CollectionInputs<R>, CollectionArtifactTypes[W]>,
    context: StageContext,
  ): Promise<CollectionArtifactTypes[W]>;
}

/**
 * Reviews one session artifact after its stage runs. A check may read artifacts the producing
 * stage cannot see, which keeps an independent reviewer independent.
 */
export interface SessionCheck<
  R extends SessionArtifactKey,
  T extends SessionArtifactKey,
> extends StageIdentity {
  readonly scope: 'session';
  readonly target: T;
  readonly reads: readonly R[];
  check(
    output: SessionArtifactTypes[T],
    inputs: SessionInputs<R>,
    context: SessionStageContext,
  ): Promise<readonly ValidationIssue[]>;
}

export interface CollectionCheck<
  R extends ArtifactKey,
  T extends CollectionArtifactKey,
> extends StageIdentity {
  readonly scope: 'collection';
  readonly target: T;
  readonly reads: readonly R[];
  check(
    output: CollectionArtifactTypes[T],
    inputs: CollectionInputs<R>,
    context: StageContext,
  ): Promise<readonly ValidationIssue[]>;
}

export type AnyStage =
  | SessionStage<SessionArtifactKey, SessionArtifactKey>
  | CollectionStage<ArtifactKey, CollectionArtifactKey>;

export type AnyStageCheck =
  | SessionCheck<SessionArtifactKey, SessionArtifactKey>
  | CollectionCheck<ArtifactKey, CollectionArtifactKey>;
