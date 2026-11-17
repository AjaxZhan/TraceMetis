import { readFile } from 'node:fs/promises';

export interface AppAssets {
  readonly script: string;
  readonly style: string;
}

let loaded: Promise<AppAssets> | undefined;

/** The bundled browser app and its stylesheet, read once per process. */
export function appAssets(): Promise<AppAssets> {
  loaded ??= Promise.all([
    readFile(new URL('./browser/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../assets/app.css', import.meta.url), 'utf8'),
  ]).then(
    ([script, style]) => ({ script, style }),
    (error: unknown) => {
      loaded = undefined;
      throw new Error(
        `The web app bundle is missing; run "npm run build" (${(error as Error).message})`,
      );
    },
  );
  return loaded;
}
