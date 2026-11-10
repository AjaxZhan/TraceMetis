import type { CommittedView, GoalSnapshot, SessionView, ViewRequest } from '@tracemetis/contracts';
import type {
  AnalysisPipeline,
  AnalysisRequest,
  AnalysisResult,
  ArtifactRef,
  ArtifactStore,
  Checkpoint,
  CommittedViewReader,
  ExportInput,
  OperationContext,
  RunContext,
  SessionExport,
  SessionStageContext,
} from '@tracemetis/core';

// Compile-time checks of the new boundaries, not runtime validation of revision or graph rules.
declare const pipeline: AnalysisPipeline;
declare const runContext: RunContext;
declare const stageContext: SessionStageContext;
declare const reader: CommittedViewReader;
declare const store: ArtifactStore;
declare const artifact: ArtifactRef;
declare const operationContext: OperationContext;
declare const view: CommittedView;
declare const snapshot: GoalSnapshot;
declare const session: SessionView;
declare const legacyResult: Omit<AnalysisResult, 'checkpoint'>;

const initial: AnalysisRequest = { inputs: [], locale: 'zh-CN', baseRevision: null };
const incremental: AnalysisRequest = { ...initial, baseRevision: 1 };
const result: Promise<AnalysisResult> = pipeline.run(incremental, runContext);
const checkpoint: Promise<Checkpoint> = result.then((value) => value.checkpoint);
const nextRevision: number = stageContext.revision;

// @ts-expect-error Callers must distinguish creating an analysis from updating a known revision.
const missingBase: AnalysisRequest = { inputs: [], locale: 'zh-CN' };
// @ts-expect-error A pipeline result must identify the durable checkpoint it represents.
const uncommittedResult: AnalysisResult = legacyResult;

// The browser-facing request/data import only contracts; the host supplies the core reader.
const firstView: ViewRequest = { runId: 'run-1' };
const laterView: ViewRequest = { ...firstView, afterRevision: 1 };
const latest: Promise<CommittedView | null> = reader.readLatest(laterView, operationContext);
// The host can assemble a committed view using only a read operation's cancellation context.
const storedCheckpoint: Promise<Checkpoint | null> = store.loadCheckpoint(
  'run-1',
  operationContext,
);
const storedArtifact: Promise<Uint8Array> = store.read(artifact, operationContext);
// @ts-expect-error Reading a view requires no analysis invocation, budget or model context.
void operationContext.budget;
// @ts-expect-error A goal snapshot alone lacks the matching presentation and evidence data.
const incompleteView: CommittedView = snapshot;

// Exporters and viewers share the same session shape without importing each other's hosts.
const exportedSession: SessionExport = session;
const exportInput: ExportInput = { sessions: view.sessions };

// @ts-expect-error Accepted revisions are replaced rather than edited in place.
view.revision = 2;
// @ts-expect-error Accepted session collections are immutable to consumers.
view.sessions.push(session);
// @ts-expect-error Updating parentage requires a new snapshot, not mutating the accepted one.
for (const goal of snapshot.goals) goal.parentId = 'different-parent';

void initial;
void checkpoint;
void nextRevision;
void missingBase;
void uncommittedResult;
void latest;
void storedCheckpoint;
void storedArtifact;
void incompleteView;
void exportedSession;
void exportInput;
