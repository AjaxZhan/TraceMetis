import type { TraceSource } from '@tracemetis/core';
import {
  PLUGIN_API_VERSION,
  type ExtensionPoints,
  type PluginDefinition,
  type PluginKind,
} from '@tracemetis/plugin-sdk';

export function plugin<K extends PluginKind, T extends ExtensionPoints[K]>(
  kind: K,
  id: string,
  description: string,
  createService: (signal: AbortSignal) => T,
) {
  return {
    manifest: {
      id,
      kind,
      description,
      dependencies: {},
      version: '0.1.0-dev.0',
      apiVersion: PLUGIN_API_VERSION,
    },
    parseConfig(value) {
      if (value !== undefined) throw new Error(`${id} takes no configuration`);
      return undefined;
    },
    async create(_config, _deps, context) {
      context.signal.throwIfAborted();
      const lifetime = new AbortController();
      const service = createService(AbortSignal.any([context.signal, lifetime.signal]));
      return {
        service,
        async dispose() {
          lifetime.abort();
        },
      };
    },
  } satisfies PluginDefinition<K, undefined>;
}

export function sourcePlugin(id: string, description: string, source: TraceSource) {
  return plugin('source', id, description, (lifetime): TraceSource => ({
    read(input, run, cursor) {
      return source.read(
        input,
        { ...run, signal: AbortSignal.any([lifetime, run.signal]) },
        cursor,
      );
    },
    ...(source.discover
      ? {
          discover: (request, context) =>
            source.discover!(request, { signal: AbortSignal.any([lifetime, context.signal]) }),
        }
      : {}),
  }));
}
