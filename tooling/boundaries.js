// @ts-check
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @typedef {object} BoundaryRule
 * @property {string} workspaces A workspace directory, or `<dir>/*` for every workspace directly under `<dir>`.
 * @property {readonly string[]} internal Workspace packages it may depend on.
 * @property {boolean} node Whether `node:` built-in modules may be imported.
 * @property {boolean} external Whether declared third-party packages may be imported.
 * @property {boolean} host Whether it is an application host, the only place that may import a
 *   module whose specifier is computed at runtime, such as a plugin listed in configuration.
 */

/**
 * The package dependency graph. Every workspace must match exactly one rule.
 * eslint.config.js and tests/boundaries.test.ts both read this list.
 * @type {readonly BoundaryRule[]}
 */
export const BOUNDARIES = [
  { workspaces: 'packages/contracts', internal: [], node: false, external: false, host: false },
  {
    workspaces: 'packages/core',
    internal: ['@tracemetis/contracts'],
    node: false,
    external: false,
    host: false,
  },
  {
    workspaces: 'packages/plugin-sdk',
    internal: ['@tracemetis/core'],
    node: false,
    external: false,
    host: false,
  },
  {
    workspaces: 'packages/runtime',
    internal: ['@tracemetis/core', '@tracemetis/plugin-sdk'],
    node: false,
    external: false,
    host: false,
  },
  {
    workspaces: 'packages/cli',
    internal: [
      '@tracemetis/runtime',
      '@tracemetis/local-store',
      '@tracemetis/trajectory',
      '@tracemetis/model-cli',
      '@tracemetis/model-anyagent',
      '@tracemetis/presentation',
      '@tracemetis/web',
    ],
    node: true,
    external: false,
    host: true,
  },
  {
    workspaces: 'plugins/model-anyagent',
    internal: ['@tracemetis/core', '@tracemetis/anyagent'],
    node: true,
    external: true,
    host: false,
  },
  {
    workspaces: 'plugins/*',
    internal: ['@tracemetis/core', '@tracemetis/plugin-sdk'],
    node: true,
    external: true,
    host: false,
  },
];

/**
 * @typedef {object} Workspace
 * @property {string} dir Repository-relative path with `/` separators.
 * @property {string} name
 * @property {readonly string[]} dependencies Runtime, peer and optional dependencies.
 */

/**
 * @param {string} path
 * @returns {Record<string, unknown>}
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * @param {unknown} field
 * @returns {string[]}
 */
function keys(field) {
  return field && typeof field === 'object' ? Object.keys(field) : [];
}

/**
 * Expands the root `workspaces` field. Supports exact directories and `<dir>/*` only.
 * @param {string} root
 * @returns {Workspace[]}
 */
export function discoverWorkspaces(root) {
  const patterns = readJson(join(root, 'package.json')).workspaces;
  if (!Array.isArray(patterns)) {
    throw new Error('The root package.json must list its workspaces.');
  }
  const dirs = patterns.flatMap((pattern) => {
    if (typeof pattern !== 'string' || /[*?{}[\]!]/.test(pattern.replace(/\/\*$/, ''))) {
      throw new Error(`Unsupported workspace pattern: ${String(pattern)}`);
    }
    if (!pattern.endsWith('/*')) {
      return [pattern];
    }
    const parent = pattern.slice(0, -2);
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`)
      .filter((dir) => existsSync(join(root, dir, 'package.json')));
  });
  return dirs.sort().map((dir) => {
    const manifest = readJson(join(root, dir, 'package.json'));
    if (typeof manifest.name !== 'string') {
      throw new Error(`${dir}/package.json has no name.`);
    }
    return {
      dir,
      name: manifest.name,
      dependencies: [
        ...keys(manifest.dependencies),
        ...keys(manifest.peerDependencies),
        ...keys(manifest.optionalDependencies),
      ],
    };
  });
}

/**
 * A rule naming the directory replaces a `<dir>/*` rule that also matches it.
 * @param {string} dir
 * @returns {BoundaryRule[]}
 */
export function rulesFor(dir) {
  const exact = BOUNDARIES.filter(({ workspaces }) => workspaces === dir);
  if (exact.length > 0) {
    return exact;
  }
  return BOUNDARIES.filter(({ workspaces }) => {
    if (!workspaces.endsWith('/*')) {
      return false;
    }
    const parent = workspaces.slice(0, -1);
    return dir.startsWith(parent) && !dir.slice(parent.length).includes('/');
  });
}
