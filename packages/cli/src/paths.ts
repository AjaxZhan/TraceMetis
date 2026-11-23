import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PathCompletion, PathEntry } from '@tracemetis/web';

/** `~` and `~/…` name the home folder, as in a shell. */
export function expandHome(path: string, home = homedir()): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

const LIMIT = 100;
/** A folder with more entries than this is listed by name only, without file dates. */
const DATED = 5000;

/**
 * The folders and `.jsonl` files a partly typed path can continue with. Hidden entries show
 * only once a dot is typed. Nothing typed lists the home folder.
 */
export async function completePath(input: string, home = homedir()): Promise<PathCompletion> {
  const typed = input === '' || input === '~' ? '~/' : input;
  const cut = typed.lastIndexOf('/') + 1;
  const base = typed.slice(0, cut);
  const prefix = typed.slice(cut).toLowerCase();
  const folder = resolve(expandHome(base || '.', home));
  let found: Dirent[];
  try {
    found = await readdir(folder, { withFileTypes: true });
  } catch {
    return { base, entries: [], more: false };
  }
  const matching = found.filter(
    (d) =>
      d.name.toLowerCase().startsWith(prefix) &&
      (prefix.startsWith('.') || !d.name.startsWith('.')),
  );
  const kinds = await Promise.all(
    matching.map(async (d) => {
      if (d.isDirectory()) return 'directory';
      if (d.isFile()) return 'file';
      if (!d.isSymbolicLink()) return undefined;
      const target = await stat(join(folder, d.name)).catch(() => undefined);
      return target?.isDirectory() ? 'directory' : target?.isFile() ? 'file' : undefined;
    }),
  );
  const directories = matching
    .filter((_, i) => kinds[i] === 'directory')
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const logs = matching
    .filter((d, i) => kinds[i] === 'file' && d.name.toLowerCase().endsWith('.jsonl'))
    .map((d) => d.name);
  const files: PathEntry[] =
    logs.length > DATED
      ? logs.sort().map((name) => ({ name, directory: false }))
      : (
          await Promise.all(
            logs.map(async (name) => {
              const time = (await stat(join(folder, name)).catch(() => undefined))?.mtime;
              return { name, directory: false, ...(time ? { modified: time.toISOString() } : {}) };
            }),
          )
        ).sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? ''));
  const entries = [...directories.map((name) => ({ name, directory: true })), ...files];
  return { base, entries: entries.slice(0, LIMIT), more: entries.length > LIMIT };
}
