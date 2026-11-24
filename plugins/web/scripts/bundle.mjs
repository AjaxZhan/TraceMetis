// Bundles the browser app into one script that the service serves and static pages inline.
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: ['src/app/main.ts'],
  outfile: 'dist/browser/app.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: process.env.TRACEMETIS_DEBUG_BUNDLE !== '1',
  // The `/*!` notices of embedded icons travel with the script into every exported page.
  legalComments: 'eof',
  charset: 'utf8',
  logLevel: 'warning',
});
