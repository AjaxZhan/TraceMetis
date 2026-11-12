# Plugin authoring

Status: draft SDK. The independent workspace `plugins/template` demonstrates the
package shape and type contract. Its check intentionally throws when invoked;
it is not a usable built-in and is never registered automatically.

## Extension points

| Kind       | Service                             | Main operation                                     |
| ---------- | ----------------------------------- | -------------------------------------------------- |
| `source`   | `TraceSource`                       | Find traces of its format and read their events    |
| `model`    | `ModelProvider`                     | Perform a bounded model invocation                 |
| `stage`    | `SessionStage` or `CollectionStage` | Produce one artifact from declared input artifacts |
| `check`    | `SessionCheck` or `CollectionCheck` | Report issues in one artifact after its stage runs |
| `exporter` | `Exporter`                          | Produce shareable artifacts                        |
| `store`    | `ArtifactStore`                     | Store artifacts and commit checkpoints             |

Grouping actions, building the goal tree and writing presentation text are all
stages; see the stage graph in [architecture](architecture.md). A stage that can
fix its own rejected output implements `repair`, which receives the rejected output
and the issues reported against it.

## Artifacts

A stage or check names the artifacts it uses, and its inputs are typed from those
names. Artifacts have a scope. A session artifact has one value per session, and
a `SessionStage` runs once per session with only that session's values. A
collection artifact has one value for all sessions of an analysis, and a
`CollectionStage` receives each session artifact it reads as a map keyed by session
ID. A plugin introduces an artifact by augmenting `SessionArtifactTypes` or
`CollectionArtifactTypes`:

```ts
import type { Action, SessionStage } from '@tracemetis/core';

declare module '@tracemetis/core' {
  interface SessionArtifactTypes {
    'example.phases': readonly { readonly title: string; readonly actionIds: string[] }[];
  }
}

export const phases: SessionStage<'trace.actions', 'example.phases'> = {
  id: 'example.phases',
  version: '1',
  execution: 'deterministic',
  scope: 'session',
  reads: ['trace.actions'],
  writes: 'example.phases',
  async run({ inputs }) {
    const actions: readonly Action[] = inputs['trace.actions'];
    return [{ title: 'All work', actionIds: actions.map((action) => action.id) }];
  },
};
```

Reading an undeclared artifact, returning the wrong type, or letting a session
stage read or write a collection artifact is a compile error. Artifact keys are
global across both scopes, so prefix new keys with the plugin namespace.

A session stage derives goal and constraint IDs from `context.sessionId`, so IDs
stay unique when sessions are combined. It preserves those IDs from
`request.previous` when a node continues across revisions, including renames and
reparenting; names, paths and array positions are not stable identities. New
snapshots use `context.revision`. Outputs are complete artifacts, not patches;
checks must validate current references after removals or action reassignment.

## Create a package

1. Use `plugins/template` as the structural example, changing the package name,
   manifest ID, kind and service interface.
2. Export the public entry point of each plugin module. Import public contracts
   through `@tracemetis/core` and `@tracemetis/plugin-sdk`.
3. Define a configuration type and `parseConfig(input: unknown)`. Invalid external
   configuration must fail before allocating resources.
4. Declare the services the factory needs in `manifest.dependencies`, by name and
   kind. A model stage declares `{ model: 'model' }`, and its factory receives
   `dependencies.model` typed as `ModelProvider`. It must not search a global
   context for the provider.
5. Return `{ service, dispose }`. Abort or finish owned requests, close handles and
   remove listeners in `dispose`. Repeated disposal must be safe. If factory setup
   fails, the factory cleans up resources allocated before the failure.
6. Add the package to the root `tsconfig.json` references and reference the
   workspaces it depends on from its own `tsconfig.json`, then run `npm run check`.
   The boundary tests find the new workspace automatically and report any missing
   reference or disallowed dependency.

Export the definition as the module's default export. A host imports only the
modules its configuration lists, parses each configuration and invokes the factory
with the bound dependencies. Installed packages the configuration does not list are
never imported. The plugin names below are illustrative:

```json
{
  "schemaVersion": "0.1",
  "plugins": [
    { "module": "@tracemetis/trajectory/claude-code" },
    { "module": "@tracemetis/trajectory/codex" },
    { "module": "@example/tracemetis-model-deepseek", "config": { "model": "deepseek-v4-flash" } },
    { "module": "./my-plugins/goal-tree.js", "bindings": { "model": "example.deepseek" } },
    { "module": "@example/tracemetis-stage-goal-tree", "enabled": false }
  ]
}
```

A binding is needed only when several plugins of the dependency's kind are loaded.
Replacing a stage means disabling one entry and enabling another, since every
artifact has exactly one producer.

## Registration and lifetime

The runtime uses one typed registry per capability:

```ts
import { PluginRegistry } from '@tracemetis/runtime';

const checks = new PluginRegistry('check');
// plugin and instance are explicitly constructed by the application.
const unregister = checks.register(plugin.manifest, instance.service);
const check = checks.resolve(plugin.manifest.id);
```

Registration rejects duplicate IDs within a capability and unsupported API
versions. Unregistering is idempotent and does not dispose the service. The
composition root owns disposal, including when registration fails after a factory
has already allocated resources. Two runs can use different registries without
introducing service-lookup scope rules.

`snapshot()` captures a registry's current contents; later changes do not affect
it. A host replaces plugins by loading a new configuration, and each run keeps the
services of the lease it started with, so nothing is replaced mid-run. Resuming an
interrupted run with different plugins still requires an application-level policy
and a provenance record.

## Compatibility and testing

- `apiVersion` identifies the plugin protocol; `version` identifies the concrete
  implementation. Configuration hashes belong to run manifests.
- Check behavior against service contracts, including failures and cancellation.
- Expect to be created and disposed several times in one process. A reload creates
  a new instance while runs may still use the old one, so instances must not share
  mutable module-level state.
- Model adapters need deterministic recorded-response tests before live evals.
- Source adapters must preserve stable IDs and source evidence across reads. Session
  IDs must be unique across sources and event IDs unique across sessions, for
  example by prefixing the format and the session ID. Each read is finite: capture
  the currently available input boundary and end with `complete: true`, even if
  the agent is still running. Do not consume incomplete trailing records.
- Bump a stage or check `version` whenever its algorithm or prompt changes; stored
  outputs are reused only while it stays the same.
- Exporters consume a presentation for exactly the snapshot revision they export.
- Store implementations must prove stale checkpoint writers are rejected.

Published third-party packages should declare SDK/core compatibility explicitly
and avoid deep imports. Current workspaces remain private development packages
until the API and release process are ready.
