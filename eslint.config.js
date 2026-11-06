import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import { discoverWorkspaces, rulesFor } from './tooling/boundaries.js';

const workspaces = discoverWorkspaces(import.meta.dirname);

// Editor feedback only; tests/boundaries.test.ts enforces the full rules.
const boundaries = workspaces.flatMap(({ dir, name }) => {
  const [rule] = rulesFor(dir);
  if (!rule) {
    return [];
  }
  const forbidden = [
    ...workspaces
      .map((workspace) => workspace.name)
      .filter((other) => other !== name && !rule.internal.includes(other)),
    ...(rule.node ? [] : ['node:*']),
  ];
  if (forbidden.length === 0) {
    return [];
  }
  return [
    {
      files: [`${dir}/src/**/*.ts`],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: forbidden,
                message: 'Respect the package boundaries in tooling/boundaries.js.',
              },
            ],
          },
        ],
      },
    },
  ];
});

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  ...boundaries,
);
