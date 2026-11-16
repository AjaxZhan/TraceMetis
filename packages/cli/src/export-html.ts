import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PluginRegistry, parseGoalSnapshot } from '@tracemetis/runtime';
import { LocalArtifactStore } from '@tracemetis/local-store';
import htmlPlugin, {
  defaultPresentation,
  parseActions,
  parseEvents,
  parsePresentation,
} from '@tracemetis/html-export';
import type { CliOutput } from './index.js';

const usage =
  'Usage: tracemetis export-html <session.goals.json> --actions <session.actions.jsonl> --out <session.html> [--events <events.jsonl>] [--presentation <presentation.json>] [--title <title>]\n';
async function jsonl(file: string): Promise<unknown[]> {
  return (await readFile(resolve(file), 'utf8'))
    .split('\n')
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s) as unknown);
}

/** The host loads and registers the exporter explicitly; the plugin only uses its injected store. */
export async function runExportHtml(args: readonly string[], output: CliOutput): Promise<number> {
  let scratch: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        actions: { type: 'string' },
        events: { type: 'string' },
        presentation: { type: 'string' },
        out: { type: 'string' },
        title: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (parsed.values.help) {
      output.stdout(usage);
      return 0;
    }
    const [file] = parsed.positionals,
      {
        actions: actionPath,
        events: eventPath,
        presentation: presentationPath,
        out,
      } = parsed.values;
    if (parsed.positionals.length !== 1 || !file || !actionPath || !out) {
      output.stderr(usage);
      return 2;
    }
    const target = resolve(out);
    if (
      [file, actionPath, eventPath, presentationPath].some(
        (path) => path && resolve(path) === target,
      )
    )
      throw new Error('HTML output must not overwrite an input file');
    const snapshot = parseGoalSnapshot(
      JSON.parse(await readFile(resolve(file), 'utf8')) as unknown,
    );
    const actions = parseActions(await jsonl(actionPath));
    const events = eventPath ? parseEvents(await jsonl(eventPath)) : [];
    const presentation = presentationPath
      ? parsePresentation(
          JSON.parse(await readFile(resolve(presentationPath), 'utf8')) as unknown,
          snapshot,
        )
      : defaultPresentation(snapshot);
    const controller = new AbortController();
    const context = {
      runId: snapshot.runId,
      signal: controller.signal,
      budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
    };
    scratch = await mkdtemp(join(tmpdir(), 'tracemetis-html-'));
    const store = new LocalArtifactStore(scratch);
    const instance = await htmlPlugin.create(
      htmlPlugin.parseConfig(
        parsed.values.title === undefined ? {} : { title: parsed.values.title },
      ),
      { store },
      {
        signal: controller.signal,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
    );
    const registry = new PluginRegistry('exporter');
    let unregister: (() => void) | undefined;
    try {
      unregister = registry.register(htmlPlugin.manifest, instance.service);
      const artifacts = await registry.resolve(htmlPlugin.manifest.id).export(
        {
          sessions: [{ sessionId: snapshot.sessionId, snapshot, actions, events, presentation }],
        },
        context,
      );
      const ref = artifacts[0]!;
      const bytes = await store.read(ref, context);
      await mkdir(dirname(target), { recursive: true });
      const pending = await mkdtemp(join(dirname(target), '.tracemetis-html-'));
      try {
        const staged = join(pending, basename(target));
        await writeFile(staged, bytes);
        await rename(staged, target);
      } finally {
        await rm(pending, { recursive: true, force: true });
      }
      output.stdout(
        JSON.stringify({
          output: target,
          exporter: htmlPlugin.manifest.id,
          contentHash: ref.contentHash,
          goals: snapshot.goals.length,
          constraints: snapshot.constraints.length,
          actions: actions.length,
        }) + '\n',
      );
    } finally {
      unregister?.();
      await instance.dispose();
      store.close();
    }
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
