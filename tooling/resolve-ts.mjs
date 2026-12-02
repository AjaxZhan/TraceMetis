// @ts-check
// Lets tests import the browser app's TypeScript sources directly: those files import each other
// as `./x.js`, the way the bundler and tsc expect, and Node only finds `./x.ts` on disk.
// Usage: node --import ./tooling/resolve-ts.mjs --test …
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      const from = context.parentURL ?? '';
      if (!/\.js$/u.test(specifier) || !/\.ts$/u.test(from) || !specifier.startsWith('.'))
        throw error;
      return next(specifier.replace(/\.js$/u, '.ts'), context);
    }
  },
});
