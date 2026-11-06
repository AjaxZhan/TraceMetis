import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnyStageCheck } from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginKind, type PluginManifest } from '@tracemetis/plugin-sdk';
import { PluginRegistry } from '@tracemetis/runtime';

function check(): AnyStageCheck {
  return {
    id: 'test.check',
    version: '0',
    execution: 'deterministic',
    scope: 'session',
    target: 'analysis.snapshot',
    reads: [],
    async check() {
      return [];
    },
  };
}

function manifest(): PluginManifest<'check'> {
  return {
    id: 'test.check',
    kind: 'check',
    version: '0.1.0-dev.0',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Test fixture',
    dependencies: {},
  };
}

test('duplicate registration rejects without replacing the active service', () => {
  const registry = new PluginRegistry('check');
  const active = check();
  registry.register(manifest(), active);
  assert.throws(() => registry.register(manifest(), check()), /already registered/);
  assert.equal(registry.resolve(manifest().id), active);
});

test('unknown plugins and unsupported API versions fail explicitly', () => {
  const registry = new PluginRegistry('check');
  assert.throws(() => registry.resolve('missing'), /not registered/);
  assert.throws(
    () => registry.register({ ...manifest(), apiVersion: PLUGIN_API_VERSION + 1 }, check()),
    /Unsupported plugin API/,
  );
  assert.deepEqual(registry.list(), []);
});

test('stale unregister callbacks cannot remove a later registration', () => {
  const registry = new PluginRegistry('check');
  const unregister = registry.register(manifest(), check());
  unregister();
  const replacement = check();
  registry.register(manifest(), replacement);
  unregister();
  assert.equal(registry.resolve(manifest().id), replacement);
});

test('manifest ownership is detached from the caller', () => {
  const registry = new PluginRegistry('check');
  const dependencies: Record<string, PluginKind> = { model: 'model' };
  const input = { ...manifest(), dependencies };
  const unregister = registry.register(input, check());
  input.id = 'changed';
  dependencies.model = 'store';
  assert.equal(registry.list()[0]?.id, 'test.check');
  assert.deepEqual(registry.list()[0]?.dependencies, { model: 'model' });
  assert.ok(Object.isFrozen(registry.list()[0]));
  assert.ok(Object.isFrozen(registry.list()[0]?.dependencies));
  unregister();
  assert.deepEqual(registry.list(), []);
});

test('unknown dependency kinds are rejected at the JavaScript boundary', () => {
  const registry = new PluginRegistry('check');
  const input = {
    ...manifest(),
    dependencies: { model: 'gpu' },
  } as unknown as PluginManifest<'check'>;
  assert.throws(() => registry.register(input, check()), /unknown dependency kind/);
  const missing = { ...manifest(), dependencies: undefined } as unknown as PluginManifest<'check'>;
  assert.throws(() => registry.register(missing, check()), /unknown dependency kind/);
});

test('snapshots keep their contents while the registry changes', () => {
  const registry = new PluginRegistry('check');
  const original = check();
  const unregister = registry.register(manifest(), original);
  const before = registry.snapshot();
  unregister();
  const replacement = check();
  registry.register(manifest(), replacement);
  assert.equal(before.resolve(manifest().id), original);
  assert.equal(registry.resolve(manifest().id), replacement);
  assert.equal(before.list().length, 1);
});

test('revisions change only when the contents change', () => {
  const registry = new PluginRegistry('check');
  const empty = registry.snapshot().revision;
  const unregister = registry.register(manifest(), check());
  assert.throws(() => registry.register(manifest(), check()), /already registered/);
  const registered = registry.snapshot().revision;
  assert.notEqual(registered, empty);
  assert.equal(registry.snapshot().revision, registered);
  unregister();
  const removed = registry.snapshot().revision;
  unregister();
  assert.notEqual(removed, registered);
  assert.equal(registry.snapshot().revision, removed);
});

test('plugin kinds are checked at the JavaScript boundary too', () => {
  const registry = new PluginRegistry('check');
  const input = { ...manifest(), kind: 'model' } as unknown as PluginManifest<'check'>;
  assert.throws(() => registry.register(input, check()), /Expected a check plugin/);
});

test('blank identifiers are rejected before registration', () => {
  const registry = new PluginRegistry('check');
  assert.throws(() => registry.register({ ...manifest(), id: '  ' }, check()), /must not be empty/);
});
