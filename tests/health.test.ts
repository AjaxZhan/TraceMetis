import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultHealthProbes } from '../packages/cli/dist/health.js';

test(
  'installing an npm agent whose global folder is off PATH links it next to npm, once',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tm-health-'));
    const npmDir = join(root, 'npm-bin');
    const prefix = join(root, 'node');
    const log = join(root, 'npm.log');
    await mkdir(npmDir);
    await writeFile(
      join(npmDir, 'npm'),
      [
        '#!/bin/sh',
        `case "$1" in`,
        `  prefix) echo "${prefix}" ;;`,
        `  install) echo "$*" >> "${log}"; mkdir -p "${prefix}/bin"`,
        `    printf '#!/bin/sh\\necho "Logged in using ChatGPT"\\n' > "${prefix}/bin/codex"`,
        `    chmod +x "${prefix}/bin/codex" ;;`,
        'esac',
      ].join('\n'),
    );
    await chmod(join(npmDir, 'npm'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = [npmDir, '/usr/bin', '/bin'].join(':');
    t.after(async () => {
      process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    });

    const before = await defaultHealthProbes.agent('codex');
    assert.deepEqual(before, { state: 'missing', detail: 'The codex command is not installed' });

    const signal = new AbortController().signal;
    await defaultHealthProbes.install!('codex', signal);
    assert.equal(await readlink(join(npmDir, 'codex')), join(prefix, 'bin', 'codex'));
    assert.equal((await defaultHealthProbes.agent('codex')).state, 'ok');

    await rm(join(npmDir, 'codex'));
    assert.deepEqual(await defaultHealthProbes.agent('codex'), {
      state: 'missing',
      detail: `The codex command is installed in ${join(prefix, 'bin')}, which is not on PATH`,
    });
    await defaultHealthProbes.install!('codex', signal);
    assert.equal((await defaultHealthProbes.agent('codex')).state, 'ok');
    assert.equal(
      (await readFile(log, 'utf8')).trim(),
      'install -g @openai/codex',
      'an installed package is linked, not installed again',
    );
  },
);
