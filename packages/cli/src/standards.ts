import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labelingSystem, type Language, type LabelingDocuments } from '@tracemetis/runtime';

/** Versioned defaults ship with the CLI; a repository directory can override all of them. */
export const standardFiles = [
  'GOAL_DEFINITION.md',
  'skills/trace-goal-labeling/REQUIREMENTS.md',
  'incremental/INCREMENTAL.md',
  'incremental/OPS.md',
  'incremental/NAMES.md',
] as const;
export const bundledStandards = fileURLToPath(new URL('../standards/', import.meta.url));

/**
 * Each file from `<directory>/<language>/`, else from `<directory>/zh/`, else from `directory`
 * itself, so a directory of one set of files, such as a run's snapshot, still reads as before.
 */
export async function readStandards(
  directory = bundledStandards,
  language: Language = 'zh',
): Promise<Record<string, string>> {
  const read = async (name: string) => {
    for (const dir of [join(directory, language), join(directory, 'zh'), directory])
      try {
        return await readFile(join(dir, name), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    throw new Error(`No ${name} in ${directory}`);
  };
  return Object.fromEntries(
    await Promise.all(standardFiles.map(async (name) => [name, await read(name)])),
  );
}

/** The labeler's system prompt, the naming spec and the documents consolidation inlines. */
export function goalStandards(
  files: Readonly<Record<string, string>>,
  materials: Readonly<Record<string, string>> = {},
  language: Language = 'zh',
) {
  const documents: LabelingDocuments = {
    'GOAL_DEFINITION.md': files[standardFiles[0]]!,
    'REQUIREMENTS.md': files[standardFiles[1]]!,
    'INCREMENTAL.md': files[standardFiles[2]]!,
    'OPS.md': files[standardFiles[3]]!,
  };
  return {
    system: labelingSystem(documents, materials, language),
    names: files[standardFiles[4]]!,
    definition: documents['GOAL_DEFINITION.md'],
    ops: documents['OPS.md'],
  };
}
