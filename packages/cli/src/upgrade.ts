import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { CliOutput } from './index.js';
import { defaultWorkDirectory } from './paths.js';
import { PACKAGE, compareVersions, latestVersion, npm, packageRoot, type Npm } from './release.js';
import { readService } from './service.js';

const upgradeUsage = `Usage: tracemetis upgrade [--check]

Installs the latest TraceMetis release from npm in place of this one, as
"npm install --global tracemetis@<version>" would. npm's own settings choose the registry.
--check only reports whether a newer release exists. Stop "tracemetis web" before upgrading.
A copy that npx, a project or a source checkout holds is not replaced; the command says how
to update it instead.

Commands in a terminal also look for a new release once a day, in the background, and say
when there is one. Set TRACEMETIS_NO_UPDATE_CHECK=1 to turn that off.
`;

export interface UpgradeHost {
  /** The folder of the running `tracemetis` package. */
  readonly root: string;
  readonly npm: Npm;
}

/** How to update a copy that "npm install --global" does not manage; undefined when it does. */
async function manualUpdate(host: UpgradeHost): Promise<string | undefined> {
  const root = await realpath(host.root);
  const folder = dirname(root);
  if (basename(folder) !== 'node_modules')
    return `This copy runs from ${root}, not from an npm installation. Update the checkout with "git pull", "npm ci" and "npm run build".`;
  if (folder.split(sep).includes('_npx'))
    return `This copy belongs to npx, which keeps its own. "npx ${PACKAGE}@latest" runs the latest release.`;
  const global = await host.npm(['root', '--global'], true);
  const globalFolder =
    global.code === 0 ? await realpath(global.stdout.trim()).catch(() => undefined) : undefined;
  if (globalFolder === folder) return undefined;
  return `This copy is installed in ${folder}, not in npm's global folder${globalFolder ? ` (${globalFolder})` : ''}. Update it the way it was installed, for example "npm install ${PACKAGE}@latest" in its project.`;
}

export async function runUpgrade(
  args: readonly string[],
  output: CliOutput,
  version: string,
  host: UpgradeHost = { root: packageRoot(), npm },
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        check: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    output.stderr(upgradeUsage);
    return 2;
  }
  const check = parsed.values.check === true;
  if (parsed.values.help) {
    output.stdout(upgradeUsage);
    return 0;
  }
  try {
    const latest = await latestVersion(host.npm);
    const order = compareVersions(latest, version);
    if (order <= 0) {
      output.stdout(
        order === 0
          ? `TraceMetis ${version} is the latest release.\n`
          : `This TraceMetis (${version}) is newer than the latest release, ${latest}.\n`,
      );
      return 0;
    }
    output.stdout(`TraceMetis ${latest} is available; this is ${version}.\n`);
    const manual = await manualUpdate(host);
    if (manual) {
      if (check) output.stdout(manual + '\n');
      else output.stderr(manual + '\n');
      return check ? 0 : 1;
    }
    if (check) {
      output.stdout('Run "tracemetis upgrade" to install it.\n');
      return 0;
    }
    const running = await readService(defaultWorkDirectory());
    if (running) {
      output.stderr(
        `TraceMetis is running (process ${running.pid}) and would keep the old version. Stop it before upgrading.\n`,
      );
      return 1;
    }
    const install = await host.npm(['install', '--global', `${PACKAGE}@${latest}`], false);
    if (install.code !== 0)
      throw new Error(`npm could not install ${PACKAGE}@${latest} (exit code ${install.code}).`);
    const installed = JSON.parse(await readFile(join(host.root, 'package.json'), 'utf8')) as {
      version: string;
    };
    output.stdout(`Upgraded TraceMetis from ${version} to ${installed.version}.\n`);
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}
