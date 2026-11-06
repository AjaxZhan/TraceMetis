import {
  PLUGIN_API_VERSION,
  isPluginKind,
  type ExtensionPoints,
  type PluginKind,
  type PluginManifest,
} from '@tracemetis/plugin-sdk';

interface Entry<K extends PluginKind> {
  readonly manifest: PluginManifest<K>;
  readonly service: ExtensionPoints[K];
}

/** Services of one kind as they were when the snapshot was taken. */
export interface RegistrySnapshot<K extends PluginKind> {
  /** Two snapshots of one registry with the same revision have the same contents. */
  readonly revision: number;
  resolve(id: string): ExtensionPoints[K];
  list(): readonly PluginManifest<K>[];
}

/** Explicit service registration. Factories and lifecycle ownership stay with the host. */
export class PluginRegistry<K extends PluginKind> {
  readonly #kind: K;
  // Replaced on every change and never mutated, so snapshots can share it.
  #entries: ReadonlyMap<string, Entry<K>> = new Map();
  #revision = 0;

  constructor(kind: K) {
    this.#kind = kind;
  }

  register(manifest: PluginManifest<K>, service: ExtensionPoints[K]): () => void {
    if (manifest.kind !== this.#kind) {
      throw new Error(`Expected a ${this.#kind} plugin, received ${manifest.kind}.`);
    }
    if (manifest.apiVersion !== PLUGIN_API_VERSION) {
      throw new Error(`Unsupported plugin API version: ${manifest.apiVersion}.`);
    }
    if (!manifest.id.trim()) {
      throw new Error('Plugin ID must not be empty.');
    }
    const dependencies: unknown = manifest.dependencies;
    if (
      typeof dependencies !== 'object' ||
      dependencies === null ||
      !Object.values(dependencies).every(isPluginKind)
    ) {
      throw new Error(`Plugin ${this.#kind}/${manifest.id} declares an unknown dependency kind.`);
    }
    if (this.#entries.has(manifest.id)) {
      throw new Error(`Plugin already registered: ${this.#kind}/${manifest.id}.`);
    }
    const entry: Entry<K> = {
      manifest: Object.freeze({
        ...manifest,
        dependencies: Object.freeze({ ...manifest.dependencies }),
      }),
      service,
    };
    this.#update((entries) => entries.set(entry.manifest.id, entry));
    return () => {
      // An old disposer must never remove a later registration with the same ID.
      if (this.#entries.get(entry.manifest.id) === entry) {
        this.#update((entries) => entries.delete(entry.manifest.id));
      }
    };
  }

  resolve(id: string): ExtensionPoints[K] {
    return this.snapshot().resolve(id);
  }

  list(): readonly PluginManifest<K>[] {
    return this.snapshot().list();
  }

  /** Later registrations and unregistrations do not affect the returned snapshot. */
  snapshot(): RegistrySnapshot<K> {
    const kind = this.#kind;
    const entries = this.#entries;
    return Object.freeze({
      revision: this.#revision,
      resolve(id: string) {
        const entry = entries.get(id);
        if (!entry) {
          throw new Error(`Plugin not registered: ${kind}/${id}.`);
        }
        return entry.service;
      },
      list() {
        return [...entries.values()].map(({ manifest }) => manifest);
      },
    });
  }

  #update(change: (entries: Map<string, Entry<K>>) => void): void {
    const next = new Map(this.#entries);
    change(next);
    this.#entries = next;
    this.#revision += 1;
  }
}
