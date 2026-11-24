import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type {
  ArtifactRef,
  ArtifactStore,
  Checkpoint,
  OperationContext,
  RunContext,
} from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginDefinition } from '@tracemetis/plugin-sdk';

import {
  createDirectory,
  hasCode,
  latestRevision,
  syncDirectory,
  writeFileAndSync,
} from './files.js';
export { publishProjectFiles } from './projects.js';
export { removeRuns, size as diskSize } from './prune.js';

function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkRef(ref: ArtifactRef): void {
  if (ref.uri !== 'sha256:' + ref.contentHash || !/^[a-f0-9]{64}$/.test(ref.contentHash)) {
    throw new Error('Invalid local artifact reference');
  }
}

export class LocalArtifactStore implements ArtifactStore {
  private readonly root: string;
  private closed = false;

  constructor(directory: string) {
    this.root = resolve(directory);
  }

  close(): void {
    this.closed = true;
  }

  private checkOpen(context: OperationContext): void {
    context.signal.throwIfAborted();
    if (this.closed) throw new Error('The local artifact store is closed');
  }

  private artifactPath(hash: string): string {
    return join(this.root, 'artifacts', hash);
  }

  private runDirectory(runId: string): string {
    return join(this.root, 'runs', digest(runId));
  }

  async read(ref: ArtifactRef, context: OperationContext): Promise<Uint8Array> {
    this.checkOpen(context);
    checkRef(ref);
    const bytes = await readFile(this.artifactPath(ref.contentHash));
    if (digest(bytes) !== ref.contentHash) throw new Error(`Corrupt artifact: ${ref.uri}`);
    return bytes;
  }

  async write(content: Uint8Array, mediaType: string, context: RunContext): Promise<ArtifactRef> {
    this.checkOpen(context);
    const hash = digest(content);
    const ref = { uri: 'sha256:' + hash, contentHash: hash, mediaType };
    const path = this.artifactPath(hash);
    try {
      await stat(path);
      return ref;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    const directory = dirname(path);
    await createDirectory(directory);
    const temporary = join(directory, '.tmp-' + randomUUID());
    try {
      await writeFileAndSync(temporary, content);
      this.checkOpen(context);
      // Concurrent writes to the same hash publish identical bytes.
      await rename(temporary, path);
      await syncDirectory(directory);
    } finally {
      await rm(temporary, { force: true });
    }
    return ref;
  }

  async loadCheckpoint(runId: string, context: OperationContext): Promise<Checkpoint | null> {
    this.checkOpen(context);
    const directory = this.runDirectory(runId);
    const revision = await latestRevision(directory);
    if (revision === null) return null;
    const file = join(directory, String(revision), 'checkpoint.json');
    const { version, checkpoint, checksum } = JSON.parse(await readFile(file, 'utf8'));
    if (version !== 1 || checkpoint?.runId !== runId || checkpoint.revision !== revision)
      throw new Error('Invalid local checkpoint identity or format');
    if (digest(JSON.stringify(checkpoint)) !== checksum)
      throw new Error('Corrupt checkpoint document');
    return checkpoint;
  }

  async commitCheckpoint(
    cp: Checkpoint,
    expectedRevision: number | null,
    context: RunContext,
  ): Promise<void> {
    this.checkOpen(context);
    if (
      cp.runId !== context.runId ||
      !Number.isSafeInteger(cp.revision) ||
      cp.revision < 1 ||
      cp.revision !== (expectedRevision ?? 0) + 1
    )
      throw new Error('Invalid checkpoint revision or run ID');

    const directory = this.runDirectory(cp.runId);
    const stale = 'Stale checkpoint revision; retry from the latest checkpoint';
    if ((await latestRevision(directory)) !== expectedRevision) throw new Error(stale);
    const refs = [
      ...cp.artifacts.map((binding) => binding.ref),
      ...cp.stages.flatMap((stage) => stage.attempts.map((attempt) => attempt.output)),
    ];
    for (const ref of refs) {
      checkRef(ref);
      try {
        if ((await stat(this.artifactPath(ref.contentHash))).isFile()) continue;
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
      throw new Error(`Missing checkpoint artifact: ${ref.uri}`);
    }
    await createDirectory(directory);
    const temporary = await mkdtemp(join(directory, '.tmp-'));
    try {
      const document = { version: 1, checkpoint: cp, checksum: digest(JSON.stringify(cp)) };
      await writeFileAndSync(
        join(temporary, 'checkpoint.json'),
        JSON.stringify(document, null, 2) + '\n',
      );
      await syncDirectory(temporary);
      this.checkOpen(context);
      // A rename cannot replace a nonempty revision directory, even when both writers
      // observed the same base. A process that exits before rename leaves only a .tmp- entry.
      try {
        await rename(temporary, join(directory, String(cp.revision)));
      } catch (error) {
        if ((await latestRevision(directory)) !== expectedRevision)
          throw new Error(stale, { cause: error });
        throw error;
      }
      await syncDirectory(directory);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

const localStore: PluginDefinition<'store', { path: string }> = {
  manifest: {
    id: 'store.local-files',
    kind: 'store',
    version: '0.1.0-dev.0',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Local file artifact and checkpoint store',
    dependencies: {},
  },
  parseConfig(value) {
    if (
      typeof value !== 'object' ||
      !value ||
      !('path' in value) ||
      typeof value.path !== 'string' ||
      !value.path.trim()
    )
      throw new Error('A checkpoint directory is required');
    return { path: value.path };
  },
  async create(config, _deps, context) {
    context.signal.throwIfAborted();
    const service = new LocalArtifactStore(config.path);
    return {
      service,
      async dispose() {
        service.close();
      },
    };
  },
};
export default localStore;
