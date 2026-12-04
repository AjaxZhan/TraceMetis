<!-- Pull requests go to the `dev` branch. If the base branch above says `main`, change it to `dev`. -->

## Summary

<!-- What does this change do, and why? -->

Closes #

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] New or changed plugin (source, model or export)
- [ ] Contract change (schema or public API)
- [ ] Documentation
- [ ] Refactor, tooling or CI

## How it was tested

<!-- Commands you ran and what you checked by hand, for example in the web workbench. -->

## Checklist

- [ ] The pull request targets `dev`.
- [ ] `npm run check` passes locally.
- [ ] Behavioral tests cover new functionality and meaningful failure cases.
- [ ] Source-, model- and export-specific behavior lives in plugins.
- [ ] Event identities and source evidence are preserved through every transformation.
- [ ] No live credentials or raw private traces are added.
- [ ] New third-party code or icons are listed in `THIRD_PARTY_NOTICES`.
- [ ] Docs are updated (`README.md`, `docs/`, plugin READMEs) where behavior changed.

## Contract and compatibility impact

<!-- Only for contract or boundary changes: describe the compatibility impact and any
schema/API version bump. Update `docs/architecture.md` if a boundary rule changed. -->
