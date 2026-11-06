import type { AnalysisPipeline, PipelineDependencies } from '@tracemetis/core';
import type { PluginContext, PluginInstance } from '@tracemetis/plugin-sdk';

/** Application-specific assembly is explicit; no service locator or automatic DI. */
export interface CompositionRoot {
  create(context: PluginContext): Promise<PluginInstance<AnalysisPipeline>>;
}

/**
 * Implement the runner against this boundary when analysis work begins. A host that reloads
 * plugins builds one pipeline per run from that run's lease.
 */
export type PipelineFactory = (dependencies: PipelineDependencies) => AnalysisPipeline;
