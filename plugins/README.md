# Plugins

Future source, model, stage, check, exporter and storage implementations belong
here as independently packaged workspaces when they need their own dependencies or
configuration.

`template` is the only current workspace. It demonstrates the SDK shape, contains
no check algorithm, and is not loaded by the CLI. See
[the authoring guide](../docs/plugins.md).
