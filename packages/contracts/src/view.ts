import type { SchemaVersion } from './common.js';
import type { GoalSnapshot } from './goals.js';
import type { Presentation } from './presentation.js';
import type { Action, TraceEvent } from './trace.js';

/** Box text of one node at one revision. */
export interface FrameLabel {
  readonly title: string;
  readonly result?: string;
}

/**
 * One committed revision of a session's goal tree. Replaying the frames in order shows how the
 * tree was built; each snapshot is complete, so a reader can jump to any frame.
 */
export interface TimelineFrame {
  /** Equals `snapshot.revision`; strictly increasing within a timeline. */
  readonly revision: number;
  /** 1-based inclusive range of the actions this revision added. Earlier ones may be reassigned. */
  readonly actions: { readonly from: number; readonly to: number };
  readonly committedAt?: string;
  /** False when issues remained after the bounded fix rounds. */
  readonly accepted: boolean;
  readonly snapshot: GoalSnapshot;
  /** Box text by node ID. A node without an entry shows its working title. */
  readonly labels: Readonly<Record<string, FrameLabel>>;
}

/** One session's complete accepted data, shared by exporters and the viewer. */
export interface SessionView {
  /** Must match the session IDs in the events, actions, snapshot and presentation. */
  readonly sessionId: string;
  readonly events: readonly TraceEvent[];
  readonly actions: readonly Action[];
  readonly snapshot: GoalSnapshot;
  /** Must match the snapshot's run ID, session ID and revision. */
  readonly presentation: Presentation;
  /** Committed revisions in order, when recorded. The last frame's snapshot is `snapshot`. */
  readonly timeline?: readonly TimelineFrame[];
}

/**
 * A full replacement view resolved from one committed checkpoint, never a patch or a stage
 * preview. All sessions belong to `runId`. The viewer replaces its accepted data atomically
 * and reconciles local interaction state by node ID. Locale is carried by each presentation.
 */
export interface CommittedView {
  readonly schemaVersion: SchemaVersion;
  readonly runId: string;
  /** The checkpoint revision; monotonically increasing within this run, starting at 1. */
  readonly revision: number;
  /**
   * Every session in the checkpoint, including unchanged sessions. Reused snapshots can have
   * an older revision than this envelope, but never a newer one. Omission removes a session
   * from the current view; omission of a node from its snapshot removes that node.
   */
  readonly sessions: readonly SessionView[];
}

/** Transport-independent request for the latest committed view of one analysis. */
export interface ViewRequest {
  readonly runId: string;
  /** Return a view only if its checkpoint revision is greater; omit for the initial load. */
  readonly afterRevision?: number;
}
