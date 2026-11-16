export { PluginRegistry } from './registry.js';
export type { RegistrySnapshot } from './registry.js';
export type * from './composition.js';
export type * from './host.js';
export { parseGoalSnapshot, checkGoals } from '@tracemetis/core';
export type { Action, GoalSnapshot, SessionStageContext } from '@tracemetis/core';
export type { GoalAnalysisResult, ModelRequest, TraceEvent, SourceRef } from '@tracemetis/core';
export type { GoalModelOptions } from '@tracemetis/core';
export { analyzeGoalBatch, goalBatches, type GoalBatchResult } from '@tracemetis/core';
