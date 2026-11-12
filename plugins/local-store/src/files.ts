import { mkdir, open, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export async function writeFileAndSync(path: string, content: Uint8Array | string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  // Node cannot open directory handles for fsync on Windows.
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function createDirectory(path: string): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true, mode: 0o700 });
  if (!firstCreated) return;
  // Persist the new directory entries up to the first existing ancestor.
  for (let current = path; ; current = dirname(current)) {
    await syncDirectory(dirname(current));
    if (current === firstCreated) return;
  }
}

export async function latestRevision(directory: string): Promise<number | null> {
  let latest: number | null = null;
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue;
      const revision = Number(entry.name);
      if (!Number.isSafeInteger(revision)) throw new Error('Invalid checkpoint revision on disk');
      if (latest === null || revision > latest) latest = revision;
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  return latest;
}
