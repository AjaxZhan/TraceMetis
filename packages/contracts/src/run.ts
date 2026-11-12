import type { ArtifactRef, SchemaVersion, SourceRef } from './common.js';
import type { ReportedIssue } from './issues.js';

export interface ComponentVersion {
  readonly id: string;
  readonly version: string;
  readonly role: string;
  readonly configurationHash: string;
}

/** One trace to analyze and the source plugin that reads it. */
export interface TraceInput {
  /** ID of the registered source plugin. */
  readonly sourceId: string;
  readonly source: SourceRef;
}

/** Durable provenance, separate from the lifetime of a plugin instance. */
export interface RunManifest {
  readonly schemaVersion: SchemaVersion;
  readonly runId: string;
  readonly createdAt: string;
  /** One input for a single session; several when related sessions are analyzed together. */
  readonly inputs: readonly TraceInput[];
  readonly components: readonly ComponentVersion[];
  readonly promptArtifacts: readonly ArtifactRef[];
}

/** A named artifact in the analysis graph and the stored content it resolves to. */
export interface ArtifactBinding {
  readonly key: string;
  /** The session the value belongs to; absent for collection artifacts. */
  readonly sessionId?: string;
  readonly ref: ArtifactRef;
}

export interface ArtifactDigest {
  readonly key: string;
  readonly sessionId?: string;
  readonly contentHash: string;
}

/** Dependencies of a completed check, including checks that reported zero issues. */
export interface CheckRecord {
  readonly checkId: string;
  readonly checkVersion: string;
  readonly configurationHash: string;
  /** The target is this attempt's output. These digests cover the check's declared reads. */
  readonly inputs: readonly ArtifactDigest[];
}

export interface StageAttempt {
  readonly output: ArtifactRef;
  readonly issues: readonly ReportedIssue[];
  /** Older attempts omit this field. Recheck them before reusing a verdict. */
  readonly checks?: readonly CheckRecord[];
}

/**
 * How one stage produced its committed output for one session, or for the collection. The first
 * attempt is the initial run and later attempts are repairs. An unchanged stage version,
 * configuration and input digest set allows the runner to reuse the output instead of rerunning
 * the stage.
 */
export interface StageRecord {
  readonly stageId: string;
  readonly stageVersion: string;
  /** Absent for collection stages. */
  readonly sessionId?: string;
  readonly configurationHash: string;
  readonly inputs: readonly ArtifactDigest[];
  readonly attempts: readonly StageAttempt[];
}

export interface SourceCursor {
  readonly input: TraceInput;
  readonly cursor: string;
}

/**
 * Committed state of one analysis revision. Only accepted stage outputs appear here.
 * Artifact bindings and reader cursors become visible together; uncommitted writes are not
 * published. Unchanged session artifacts may be reused from an earlier checkpoint.
 */
export interface Checkpoint {
  readonly runId: string;
  /** Starts at 1 and increases by one for each successful commit in this run. */
  readonly revision: number;
  readonly configurationHash: string;
  readonly artifacts: readonly ArtifactBinding[];
  readonly stages: readonly StageRecord[];
  /** Each input is read independently, so each keeps its own position. */
  readonly cursors: readonly SourceCursor[];
}
