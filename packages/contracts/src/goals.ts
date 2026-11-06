import type { Claim, Evidence, SchemaVersion } from './common.js';

export type GoalStatus =
  | 'unknown'
  | 'active'
  | 'achieved'
  | 'partially-achieved'
  | 'failed'
  | 'abandoned'
  | 'not-attempted';

export interface NodeRef {
  readonly kind: 'goal' | 'constraint';
  readonly id: string;
}

export type SubjectRef = NodeRef | { readonly kind: 'action'; readonly id: string };

/** A change in task meaning, independent of a new analysis revision. */
export interface GoalVersion {
  readonly version: number;
  readonly description: string;
  readonly evidence: readonly Evidence[];
  /** Requirements this version adds to the previous one. */
  readonly requirements: readonly Claim[];
  /** The goal whose work produced this version, such as reading the task. Absent for version 0. */
  readonly producedBy?: string;
  readonly effectiveFromEventId?: string;
}

/** Something that happened during a goal, as opposed to a result the agent pursued. */
export interface Incident {
  readonly description: Claim;
  readonly actionId: string;
}

export interface Goal {
  /** Unique across the sessions of an analysis, for example by prefixing the session ID. */
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: 'goal' | 'attempt' | 'iteration';
  /** Side goals are roots unrelated to the main task. Only roots may be `side`. */
  readonly track: 'main' | 'side';
  /** Working name. Reader-facing titles belong to `Presentation`. */
  readonly title: string;
  readonly status: GoalStatus;
  readonly evidence: readonly Evidence[];
  /** Empty unless the agent's understanding of this goal changed during the run. */
  readonly versions: readonly GoalVersion[];
  /** How the goal must be pursued. A goal with versions records them per version instead. */
  readonly requirements: readonly Claim[];
  readonly incidents: readonly Incident[];
  /** Steps prescribed by reference material, such as a skill, that the agent did not perform. */
  readonly skippedSteps: readonly Claim[];
  readonly outcome?: Claim;
}

export type ConstraintStatus = 'unknown' | 'held' | 'violated';

/** A condition maintained throughout its scope; it has no completion moment. */
export interface Constraint {
  /** Unique across the sessions of an analysis, like goal IDs. */
  readonly id: string;
  /** Scope of the constraint; null applies to the whole run. */
  readonly goalId: string | null;
  readonly description: string;
  readonly evidence: readonly Evidence[];
  readonly status: ConstraintStatus;
  readonly outcome?: Claim;
}

export interface ActionAssignment {
  readonly actionId: string;
  /** Null explicitly represents unknown attribution. */
  readonly target: NodeRef | null;
  readonly rationale: Claim;
}

export interface GoalRelation {
  readonly kind: 'precedes' | 'depends-on';
  readonly from: string;
  readonly to: string;
  readonly rationale: Claim;
}

/** A judgement where another reading is defensible, kept for reviewers. */
export interface Uncertainty {
  readonly subjects: readonly SubjectRef[];
  readonly chosen: string;
  readonly alternative: string;
  readonly rationale: Claim;
}

/** The goal structure of one session. Relations across sessions belong to collection artifacts. */
export interface GoalSnapshot {
  readonly schemaVersion: SchemaVersion;
  readonly runId: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly goals: readonly Goal[];
  readonly constraints: readonly Constraint[];
  readonly assignments: readonly ActionAssignment[];
  readonly relations: readonly GoalRelation[];
  readonly uncertainties: readonly Uncertainty[];
}
