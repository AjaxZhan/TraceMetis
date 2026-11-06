import type { Evidence } from './common.js';
import type { SubjectRef } from './goals.js';

export interface ValidationIssue {
  /** Stable rule identifier, for example `goal.parent-missing`. */
  readonly code: string;
  /** Errors block a commit; warnings are recorded and reported. */
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly subject?: SubjectRef;
  /** Specification clause the rule enforces. */
  readonly specRef?: string;
  readonly evidence?: readonly Evidence[];
}

/** An issue as persisted by the runner, attributed to the check that produced it. */
export interface ReportedIssue extends ValidationIssue {
  readonly checkId: string;
  readonly checkVersion: string;
}
