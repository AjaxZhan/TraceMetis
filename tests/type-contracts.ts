import type {
  AnyStage,
  CollectionStage,
  GoalSnapshot,
  ModelProvider,
  SessionCheck,
  SessionStage,
  TraceSource,
} from '@tracemetis/core';
import {
  PLUGIN_API_VERSION,
  type PLUGIN_KINDS,
  type PluginDefinition,
  type PluginKind,
  type PluginManifest,
} from '@tracemetis/plugin-sdk';
import { PluginRegistry, type ServiceLease } from '@tracemetis/runtime';

// Compile-time regression checks; this file is typechecked, never executed.

declare module '@tracemetis/core' {
  interface SessionArtifactTypes {
    'test.notes': readonly string[];
  }
  interface CollectionArtifactTypes {
    'test.links': readonly { readonly from: string; readonly to: string }[];
  }
}

declare const model: ModelProvider;
declare const checkManifest: PluginManifest<'check'>;
declare const stageManifest: PluginManifest<'stage'>;

const project: SessionStage<'trace.events', 'trace.actions'> = {
  id: 'test.project',
  version: '1',
  execution: 'deterministic',
  scope: 'session',
  reads: ['trace.events'],
  writes: 'trace.actions',
  async run({ inputs }, context) {
    // @ts-expect-error A stage cannot see artifacts it did not declare.
    void inputs['analysis.snapshot'];
    return inputs['trace.events'].map((event) => ({
      id: event.id,
      eventIds: [event.id],
      kind: 'tool',
      sessionId: context.sessionId,
      agentId: event.agentId,
      description: event.text ?? '',
    }));
  },
};

const notes: SessionStage<'trace.actions', 'test.notes'> = {
  id: 'test.notes',
  version: '1',
  execution: 'model',
  scope: 'session',
  reads: ['trace.actions'],
  writes: 'test.notes',
  async run({ inputs }) {
    return inputs['trace.actions'].map((action) => action.description);
  },
  async repair({ rejected, issues }) {
    return rejected.filter((_, index) => index >= issues.length);
  },
};

const wrongOutput: SessionStage<'trace.actions', 'test.notes'> = {
  id: 'test.wrong',
  version: '1',
  execution: 'deterministic',
  scope: 'session',
  reads: ['trace.actions'],
  writes: 'test.notes',
  // @ts-expect-error The output must match the artifact type of `writes`.
  async run() {
    return 42;
  },
};

// A collection stage sees every session's value of a session artifact, keyed by session ID.
const links: CollectionStage<'analysis.snapshot', 'test.links'> = {
  id: 'test.links',
  version: '1',
  execution: 'model',
  scope: 'collection',
  reads: ['analysis.snapshot'],
  writes: 'test.links',
  async run({ inputs }) {
    const snapshots: ReadonlyMap<string, GoalSnapshot> = inputs['analysis.snapshot'];
    const sessions = [...snapshots.keys()];
    return sessions.slice(1).map((to, index) => ({ from: sessions[index] ?? to, to }));
  },
};

// @ts-expect-error A session stage cannot depend on all sessions.
declare const sessionReadsCollection: SessionStage<'test.links', 'test.notes'>;
// @ts-expect-error A session stage cannot write a collection artifact.
declare const sessionWritesCollection: SessionStage<'trace.actions', 'test.links'>;

// An independent reviewer may read artifacts the producing stage cannot see.
const review: SessionCheck<'trace.events' | 'trace.actions', 'analysis.snapshot'> = {
  id: 'test.review',
  version: '1',
  execution: 'model',
  scope: 'session',
  target: 'analysis.snapshot',
  reads: ['trace.events', 'trace.actions'],
  async check(snapshot, inputs) {
    return snapshot.assignments.length === inputs['trace.actions'].length
      ? []
      : [{ code: 'assignment.missing', severity: 'error', message: 'Unassigned actions.' }];
  },
};

const files: TraceSource = {
  async *discover({ roots }, context) {
    // @ts-expect-error Discovery happens before any analysis run exists.
    void context.runId;
    for (const uri of roots ?? []) {
      yield { source: { uri, locator: '' }, sizeBytes: 0 };
    }
  },
  async *read() {},
};

// A source that cannot enumerate its inputs omits discovery.
const pipe: TraceSource = { async *read() {} };

const stages: readonly AnyStage[] = [project, notes, links];
const stageRegistry = new PluginRegistry('stage');
stageRegistry.register(stageManifest, project);

const checkRegistry = new PluginRegistry('check');
checkRegistry.register(checkManifest, review);
// @ts-expect-error A model provider cannot occupy a check extension point.
checkRegistry.register(checkManifest, model);
// @ts-expect-error A stage cannot occupy a check extension point.
checkRegistry.register(checkManifest, project);

// A host creates plugins from configuration using the dependencies their manifests declare.
const summarizer: PluginDefinition<'stage', undefined, { model: 'model' }> = {
  manifest: {
    id: 'test.summarizer',
    kind: 'stage',
    version: '1',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Type fixture',
    dependencies: { model: 'model' },
  },
  parseConfig() {
    return undefined;
  },
  async create(_config, dependencies) {
    const provider: ModelProvider = dependencies.model;
    // @ts-expect-error A factory receives only the dependencies its manifest declares.
    void dependencies.store;
    void provider;
    return { service: notes, async dispose() {} };
  },
};

type UnlistedKind = Exclude<PluginKind, (typeof PLUGIN_KINDS)[number]>;
const everyKindListed: [UnlistedKind] extends [never] ? true : false = true;

declare const lease: ServiceLease;
const leasedStage: AnyStage = lease.services.stage.resolve('test.notes');
// @ts-expect-error Each kind of a lease resolves only services of that kind.
const leasedModelAsStage: AnyStage = lease.services.model.resolve('test.model');

void stages;
void wrongOutput;
void sessionReadsCollection;
void sessionWritesCollection;
void files;
void pipe;
void summarizer;
void everyKindListed;
void leasedStage;
void leasedModelAsStage;
