import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import { BOUNDARIES, discoverWorkspaces, rulesFor } from '../tooling/boundaries.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const workspaces = discoverWorkspaces(root);
const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));

const toPosix = (path: string) => path.split(sep).join('/');

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return (specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)).join('/');
}

/** Workspace directories referenced by a tsconfig, relative to the repository root. */
function references(tsconfigPath: string): string[] {
  const { config, error } = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  assert.ok(!error, `${relative(root, tsconfigPath)} cannot be parsed`);
  const refs = (config as { references?: { path: string }[] }).references ?? [];
  return refs.map(({ path }) => toPosix(relative(root, resolve(dirname(tsconfigPath), path))));
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

function moduleSpecifiers(file: string, host: boolean): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      assert.ok(ts.isStringLiteral(node.moduleSpecifier));
      found.push(node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      assert.ok(ts.isStringLiteral(node.argument.literal));
      found.push(node.argument.literal.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) {
        found.push(argument.text);
      } else {
        assert.ok(
          host,
          `${toPosix(relative(root, file))}: only host workspaces may import computed specifiers`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
  return found;
}

test('every boundary rule matches a workspace', () => {
  for (const rule of BOUNDARIES) {
    assert.ok(
      workspaces.some(({ dir }) => rulesFor(dir).includes(rule)),
      `tooling/boundaries.js rule ${rule.workspaces} matches no workspace`,
    );
  }
});

test('the root tsconfig builds every workspace', () => {
  assert.deepEqual(
    references(join(root, 'tsconfig.json')).sort(),
    workspaces.map(({ dir }) => dir).sort(),
  );
});

for (const workspace of workspaces) {
  test(`${workspace.dir} respects its dependency boundary`, () => {
    const rules = rulesFor(workspace.dir);
    assert.equal(rules.length, 1, `${workspace.dir} must match one rule in tooling/boundaries.js`);
    const rule = rules[0]!;

    const internal = workspace.dependencies.filter((name) => byName.has(name));
    for (const name of workspace.dependencies) {
      assert.ok(
        byName.has(name) ? rule.internal.includes(name) : rule.external,
        `${workspace.dir} may not depend on ${name}`,
      );
    }

    const location = join(root, workspace.dir);
    const tsconfig = join(location, 'tsconfig.json');
    assert.ok(existsSync(tsconfig), `${workspace.dir} has no tsconfig.json`);
    assert.deepEqual(
      references(tsconfig).sort(),
      internal.map((name) => byName.get(name)!.dir).sort(),
      `${workspace.dir}/tsconfig.json references must match its workspace dependencies`,
    );

    const src = join(location, 'src');
    assert.ok(existsSync(src), `${workspace.dir} has no src directory`);
    for (const file of sourceFiles(src)) {
      for (const specifier of moduleSpecifiers(file, rule.host)) {
        const message = `${toPosix(relative(root, file))} imports ${specifier}`;
        if (specifier.startsWith('.')) {
          assert.ok(!relative(src, resolve(dirname(file), specifier)).startsWith('..'), message);
        } else if (specifier.startsWith('node:')) {
          assert.ok(rule.node, message);
        } else {
          const name = packageName(specifier);
          assert.ok(workspace.dependencies.includes(name), `${message}, which is not declared`);
          assert.ok(!byName.has(name) || specifier === name, `${message}, a deep import`);
        }
      }
    }
  });
}
