import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PathCompletion, PathEntry } from '@tracemetis/web';

export const defaultWorkDirectory = () =>
  resolve(process.env.TRACEMETIS_WORK_DIR || join(homedir(), '.tracemetis'));

/** `~` and `~/…` name the home folder, as in a shell. */
export function expandHome(path: string, home = homedir()): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

const LIMIT = 100;
/** A folder with more entries than this is listed by name only, without file dates. */
export const DATED = 5000;

/** The folder part of a typed path, up to its last slash, and the start of a name after it. */
export function typedPath(input: string): { readonly base: string; readonly prefix: string } {
  const typed = input === '' || input === '~' ? '~/' : input;
  const cut = typed.lastIndexOf('/') + 1;
  return { base: typed.slice(0, cut), prefix: typed.slice(cut).toLowerCase() };
}

/** Folders by name, then logs newest first, or by name when they are too many to date. */
export function completion(
  base: string,
  directories: readonly string[],
  logs: readonly PathEntry[],
): PathCompletion {
  const files =
    logs.length > DATED
      ? [...logs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      : [...logs].sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? ''));
  const entries = [
    ...[...directories]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => ({ name, directory: true })),
    ...files,
  ];
  return { base, entries: entries.slice(0, LIMIT), more: entries.length > LIMIT };
}

/**
 * The folders and `.jsonl` files a partly typed path can continue with, hidden ones included.
 * Nothing typed lists the home folder.
 */
export async function completePath(input: string, home = homedir()): Promise<PathCompletion> {
  const { base, prefix } = typedPath(input);
  const folder = resolve(expandHome(base || '.', home));
  let found: Dirent[];
  try {
    found = await readdir(folder, { withFileTypes: true });
  } catch {
    return { base, entries: [], more: false };
  }
  const matching = found.filter((d) => d.name.toLowerCase().startsWith(prefix));
  const kinds = await Promise.all(
    matching.map(async (d) => {
      if (d.isDirectory()) return 'directory';
      if (d.isFile()) return 'file';
      if (!d.isSymbolicLink()) return undefined;
      const target = await stat(join(folder, d.name)).catch(() => undefined);
      return target?.isDirectory() ? 'directory' : target?.isFile() ? 'file' : undefined;
    }),
  );
  const directories = matching.filter((_, i) => kinds[i] === 'directory').map((d) => d.name);
  const logs = matching
    .filter((d, i) => kinds[i] === 'file' && d.name.toLowerCase().endsWith('.jsonl'))
    .map((d) => d.name);
  const files: PathEntry[] =
    logs.length > DATED
      ? logs.map((name) => ({ name, directory: false }))
      : await Promise.all(
          logs.map(async (name) => {
            const time = (await stat(join(folder, name)).catch(() => undefined))?.mtime;
            return { name, directory: false, ...(time ? { modified: time.toISOString() } : {}) };
          }),
        );
  return completion(base, directories, files);
}
