import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  createDirectory,
  hasCode,
  latestRevision,
  syncDirectory,
  writeFileAndSync,
} from './files.js';

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function safeName(text: string): string {
  const name = Array.from(text, (ch) =>
    ch.charCodeAt(0) < 32 || '<>:"/\\|?*%'.includes(ch)
      ? '%' + ch.charCodeAt(0).toString(16).padStart(2, '0')
      : ch,
  ).join('');
  if (!name || name === '.' || name === '..') return shortHash(text);
  return Buffer.byteLength(name) <= 180
    ? name
    : Array.from(name).slice(0, 36).join('') + '-' + shortHash(text);
}

// Link a complete identity file only if the name is still available.
async function ownedDirectory(parent: string, name: string, owner: string): Promise<string> {
  for (const candidate of [name, name + '-' + shortHash(owner)]) {
    const directory = join(parent, candidate);
    const marker = join(directory, '.source');
    try {
      if ((await readFile(marker, 'utf8')) === owner) return directory;
      continue;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    await createDirectory(directory);
    const temporary = join(directory, '.tmp-' + randomUUID());
    try {
      await writeFileAndSync(temporary, owner);
      try {
        await link(temporary, marker);
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
      await syncDirectory(directory);
    } finally {
      await rm(temporary, { force: true });
    }
    if ((await readFile(marker, 'utf8')) === owner) return directory;
  }
  throw new Error('Project artifact name is already in use: ' + name);
}

export async function publishProjectFiles(options: {
  workDirectory: string;
  sourceDirectory: string;
  stem: string;
  runId: string;
  revision: number;
  files: Readonly<Record<string, () => string>>;
}): Promise<{ projectDirectory: string; stem: string }> {
  const { workDirectory, sourceDirectory, runId, revision, files } = options;
  const projectDirectory = await ownedDirectory(
    join(workDirectory, 'projects'),
    safeName(sourceDirectory.replace(/[/\\]/g, '-')),
    sourceDirectory,
  );
  const history = await ownedDirectory(
    join(projectDirectory, '.history'),
    safeName(options.stem),
    runId,
  );
  const stem = basename(history);
  const names = Object.keys(files);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    names.some((name) => !/^[a-z][a-z0-9_.-]*$/.test(name))
  )
    throw new Error('Invalid project revision or artifact suffix');
  const committed = join(history, String(revision));
  const exists = await stat(committed).catch((error) => {
    if (!hasCode(error, 'ENOENT')) throw error;
    return undefined;
  });
  if (!exists) {
    const pending = await mkdtemp(join(history, '.tmp-'));
    try {
      for (const suffix of names)
        await writeFileAndSync(join(pending, stem + '.' + suffix), files[suffix]!());
      await syncDirectory(pending);
      try {
        await rename(pending, committed);
      } catch (error) {
        if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY')) throw error;
      }
      await syncDirectory(history);
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
  }
  // Expose regular files that can be opened or edited without changing an archived revision.
  // If a later revision arrives while copying, finish by publishing that revision.
  let latest: number | null;
  do {
    latest = await latestRevision(history);
    if (latest === null) throw new Error('Missing project revision');
    for (const suffix of names) {
      const filename = stem + '.' + suffix;
      const temporary = join(projectDirectory, '.tmp-' + randomUUID());
      try {
        await copyFile(
          join(history, String(latest), filename),
          temporary,
          constants.COPYFILE_FICLONE,
        );
        await rename(temporary, join(projectDirectory, filename));
      } finally {
        await rm(temporary, { force: true });
      }
    }
    await syncDirectory(projectDirectory);
  } while (latest !== (await latestRevision(history)));
  return { projectDirectory, stem };
}
