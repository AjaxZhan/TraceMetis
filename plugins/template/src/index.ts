import type { SessionCheck } from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginDefinition } from '@tracemetis/plugin-sdk';

/** Compile-checked authoring template. Never registered by the application. */
const template: PluginDefinition<'check', undefined> = {
  manifest: {
    id: 'example.check',
    kind: 'check',
    version: '0.1.0-dev.0',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Authoring template; the check is intentionally unimplemented.',
    dependencies: {},
  },
  parseConfig(input) {
    if (input !== undefined) {
      throw new Error('This template has no configuration.');
    }
    return undefined;
  },
  async create(_config, _dependencies, context) {
    context.signal.throwIfAborted();
    const service: SessionCheck<'trace.actions', 'analysis.snapshot'> = {
      id: 'example.check',
      version: '0.1.0',
      execution: 'deterministic',
      scope: 'session',
      target: 'analysis.snapshot',
      reads: ['trace.actions'],
      async check() {
        throw new Error('Implement this check before registering it.');
      },
    };
    return {
      service,
      async dispose() {
        // Release resources owned by this plugin here.
      },
    };
  },
};

export default template;
