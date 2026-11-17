import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labelingSystem, type LabelingDocuments } from '@tracemetis/runtime';

/** Versioned defaults ship with the CLI; a repository directory can override all of them. */
export const standardFiles = [
  'GOAL_DEFINITION.md',
  'skills/trace-goal-labeling/REQUIREMENTS.md',
  'incremental/INCREMENTAL.md',
  'incremental/OPS.md',
  'incremental/NAMES.md',
] as const;
export const bundledStandards = fileURLToPath(new URL('../standards/', import.meta.url));

export async function readStandards(directory = bundledStandards): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      standardFiles.map(async (name) => [name, await readFile(join(directory, name), 'utf8')]),
    ),
  );
}

/** The labeler's system prompt, the naming spec and the documents consolidation inlines. */
export function goalStandards(
  files: Readonly<Record<string, string>>,
  materials: Readonly<Record<string, string>> = {},
) {
  const documents: LabelingDocuments = {
    'GOAL_DEFINITION.md': files[standardFiles[0]]!,
    'REQUIREMENTS.md': files[standardFiles[1]]!,
    'INCREMENTAL.md': files[standardFiles[2]]!,
    'OPS.md': files[standardFiles[3]]!,
  };
  return {
    system: labelingSystem(documents, materials),
    names: files[standardFiles[4]]!,
    definition: documents['GOAL_DEFINITION.md'],
    ops: documents['OPS.md'],
  };
}
