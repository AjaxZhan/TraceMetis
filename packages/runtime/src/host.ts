import type { JsonValue, SchemaVersion } from '@tracemetis/core';
import type { PluginContext, PluginKind } from '@tracemetis/plugin-sdk';
import type { RegistrySnapshot } from './registry.js';

/** One plugin in a host configuration file. */
export interface PluginEntry {
  /**
   * Package name, or a path relative to the configuration file. The module's default export is
   * a `PluginDefinition`.
   */
  readonly module: string;
  /** Passed to the plugin's `parseConfig`. */
  readonly config?: JsonValue;
  /**
   * The plugin ID that satisfies each manifest dependency, by dependency name. An unbound
   * dependency uses the only loaded plugin of its kind and fails if there are none or several.
   */
  readonly bindings?: Readonly<Record<string, string>>;
  /** Defaults to true. A disabled entry stays in the file but is not loaded. */
  readonly enabled?: boolean;
}

/** The plugins a host loads. Replacing a stage means disabling one entry and enabling another. */
export interface HostConfig {
  readonly schemaVersion: SchemaVersion;
  readonly plugins: readonly PluginEntry[];
}

/**
 * Imports one module by specifier. The host application supplies it, which keeps the runtime
 * free of Node APIs. A host that reloads plugins returns a fresh module instance on every call.
 */
export type ModuleImporter = (specifier: string) => Promise<unknown>;

/** Every registered service, fixed when the snapshot was taken. */
export type ServiceSnapshot = { readonly [K in PluginKind]: RegistrySnapshot<K> };

export interface ServiceLease {
  readonly services: ServiceSnapshot;
  /** Lets instances replaced since the lease was taken be disposed. Repeated calls are safe. */
  release(): void;
}

/**
 * Loads plugins from configuration and keeps them registered. Contract only.
 *
 * - `load` is atomic. If any plugin fails to import, parse its configuration, be created or be
 *   registered, everything that call created is disposed and the previous plugins stay active.
 * - Plugins are created after the plugins they depend on. Dependency cycles are rejected.
 * - A run takes one lease when it starts and holds it until it ends, so a reload affects only
 *   later runs. A replaced instance is disposed once no lease includes it.
 */
export interface PluginHost {
  /** Replaces the active plugins. Every call imports modules again, picking up changed code. */
  load(config: HostConfig): Promise<void>;
  lease(): ServiceLease;
  /** Stops issuing leases, waits for outstanding ones, then disposes every instance. */
  dispose(): Promise<void>;
}

export interface PluginHostOptions {
  readonly importer: ModuleImporter;
  readonly context: PluginContext;
}

export type PluginHostFactory = (options: PluginHostOptions) => PluginHost;
