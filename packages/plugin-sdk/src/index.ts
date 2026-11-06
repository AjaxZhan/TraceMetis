import type {
  AnyStage,
  AnyStageCheck,
  ArtifactStore,
  Exporter,
  ModelProvider,
  TraceSource,
} from '@tracemetis/core';

export const PLUGIN_API_VERSION = 1;

export interface ExtensionPoints {
  readonly source: TraceSource;
  readonly model: ModelProvider;
  readonly stage: AnyStage;
  readonly check: AnyStageCheck;
  readonly exporter: Exporter;
  readonly store: ArtifactStore;
}

export type PluginKind = keyof ExtensionPoints;

/** Every extension point, for validating manifests that arrive without type information. */
export const PLUGIN_KINDS = [
  'source',
  'model',
  'stage',
  'check',
  'exporter',
  'store',
] as const satisfies readonly PluginKind[];

export function isPluginKind(value: unknown): value is PluginKind {
  return PLUGIN_KINDS.some((kind) => kind === value);
}

/** Services a plugin needs from other plugins, keyed by the name its factory receives them under. */
export type DependencySpec = Readonly<Record<string, PluginKind>>;

export type ResolvedDependencies<D extends DependencySpec> = {
  readonly [N in keyof D]: ExtensionPoints[D[N]];
};

export interface PluginManifest<
  K extends PluginKind = PluginKind,
  D extends DependencySpec = DependencySpec,
> {
  readonly id: string;
  readonly kind: K;
  readonly version: string;
  readonly apiVersion: number;
  readonly description: string;
  /** Lets a host create the plugin from configuration without knowing its types. */
  readonly dependencies: D;
}

export interface PluginLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The host owns this lifetime; each analysis call has its own RunContext.signal. */
export interface PluginContext {
  readonly signal: AbortSignal;
  readonly logger: PluginLogger;
}

export interface PluginInstance<T> {
  readonly service: T;
  /** Release owned resources. Implementations must make repeated disposal safe. */
  dispose(): Promise<void>;
}

/**
 * The default export of a plugin module. Configuration and dependencies stay typed all the way
 * to the composition root.
 */
export interface PluginDefinition<
  K extends PluginKind,
  Config,
  D extends DependencySpec = Record<never, never>,
> {
  readonly manifest: PluginManifest<K, D>;
  parseConfig(input: unknown): Config;
  create(
    config: Config,
    dependencies: ResolvedDependencies<D>,
    context: PluginContext,
  ): Promise<PluginInstance<ExtensionPoints[K]>>;
}
