// @ts-check
// Sets one version on the workspace root, every workspace package, the exact versions they use for
// each other, and the matching package-lock.json entries. With --check, fails if any differ instead.
// Usage: node tooling/version.mjs [--check] <version>
import console from 'node:console';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const root = join(import.meta.dirname, '..');
const check = process.argv.includes('--check');
const version = process.argv.slice(2).find((arg) => arg !== '--check');
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
  console.error('Usage: node tooling/version.mjs [--check] <version>');
  process.exit(2);
}

/** @param {string} path */
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
/** @param {string} path @param {unknown} value */
const write = (path, value) =>
  writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`);

const dirs = ['packages', 'plugins'].flatMap((parent) =>
  readdirSync(join(root, parent))
    .map((name) => `${parent}/${name}`)
    .filter((dir) => existsSync(join(root, dir, 'package.json'))),
);
const names = new Set(dirs.map((dir) => read(`${dir}/package.json`).name));
const fields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/** @type {string[]} */
const mismatches = [];

/** @param {string} where @param {Record<string, any>} manifest */
const update = (where, manifest) => {
  if (manifest.version !== version) mismatches.push(`${where}: version ${manifest.version}`);
  manifest.version = version;
  for (const field of fields) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      if (!names.has(name) || manifest[field][name] === version) continue;
      mismatches.push(`${where}: ${field}.${name} ${manifest[field][name]}`);
      manifest[field][name] = version;
    }
  }
};

const lock = read('package-lock.json');
for (const dir of ['', ...dirs]) {
  const path = dir ? `${dir}/package.json` : 'package.json';
  const manifest = read(path);
  update(path, manifest);
  if (!check) write(path, manifest);
  const entry = lock.packages[dir];
  if (!entry) throw new Error(`package-lock.json: no entry for "${dir}"; run npm install`);
  update(`package-lock.json "${dir}"`, entry);
}
if (lock.version !== undefined) {
  if (lock.version !== version) mismatches.push(`package-lock.json: version ${lock.version}`);
  lock.version = version;
}

if (check) {
  if (mismatches.length > 0) {
    console.error(`Not every version is ${version}:\n  ${mismatches.join('\n  ')}`);
    process.exit(1);
  }
} else {
  write('package-lock.json', lock);
  console.log(`Set ${dirs.length + 1} packages to ${version}.`);
}
