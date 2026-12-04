// @ts-check
// Copies the root README into the `tracemetis` package for its npm page. npm cannot follow the
// README's paths into the repository, so they become GitHub URLs on the main branch.
// Usage: node tooling/npm-readme.mjs [--remove]
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const root = join(import.meta.dirname, '..');
const cli = join(root, 'packages', 'cli');
const target = join(cli, 'README.md');

if (process.argv.includes('--remove')) {
  rmSync(target, { force: true });
} else {
  const { repository } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
  const repo = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/u.exec(repository?.url ?? '')?.[1];
  if (!repo)
    throw new Error('packages/cli/package.json: repository.url is not a GitHub repository');
  const absolute = (/** @type {string} */ url) => {
    if (/^(?:[a-z][a-z+.-]*:|#|\/)/iu.test(url)) return url;
    const image = /\.(?:svg|png|jpe?g|gif|webp)$/iu.test(url.split('#')[0] ?? '');
    const base = image
      ? `https://raw.githubusercontent.com/${repo}/main/`
      : `https://github.com/${repo}/blob/main/`;
    return base + url;
  };
  const text = readFileSync(join(root, 'README.md'), 'utf8')
    .replace(/\]\(([^)\s]+)\)/gu, (_, url) => `](${absolute(url)})`)
    .replace(/\b(src|srcset|href)="([^"]+)"/gu, (_, attr, url) => `${attr}="${absolute(url)}"`);
  writeFileSync(target, text);
}
