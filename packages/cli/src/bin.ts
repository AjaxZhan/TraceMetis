#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCli } from './index.js';
import { releaseNotice } from './release.js';

const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};
const args = process.argv.slice(2);

const notice = await releaseNotice(args, metadata.version).catch(() => undefined);
if (notice) process.stderr.write(notice);

process.exitCode = await runCli(args, metadata.version, {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
});
