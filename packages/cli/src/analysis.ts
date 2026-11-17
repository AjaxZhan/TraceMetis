import { createHash } from 'node:crypto';
import { access, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseGoalSnapshot } from '@tracemetis/runtime';
import { parseActions, parseEvents, parsePresentation } from '@tracemetis/html-export';
import { parseConfig as presentationConfig } from '@tracemetis/presentation';
import {
  parseServices,
  validateServiceBindings,
  type Services,
  type AgentClient,
} from '@tracemetis/model-anyagent';
import { readConfig, type UserConfig } from './config.js';
import { runGoalAnalysis } from './analyze.js';
import { runPresentation } from './presentation.js';
import { readStandards } from './standards.js';
import { writeJson, writeText } from './goal-run.js';
import type { CliOutput } from './index.js';

const usage = `Usage: tracemetis analyze <claude-code|codex> <trace.jsonl> --out <directory>
  [--labeler claude|codex|pi|cursor] [--label_model <model>]
  [--presentation_client <client>] [--presentation_model <model>]
  [--service <name>] [--services <file>]
  [--label_service <name>] [--presentation_service <name>]
  [--material <file>] [--standards_dir <directory>] [--rounds 3]
  [--concurrency 3] [--state_dir <directory>] [--resume] [--retry_output_tokens <limit>]

Analyze one completed log through AnyAgent. Each batch is labeled with one ops call, checked
by the program and fixed in the same conversation; box names and conclusions are written
after each batch. The output directory contains session.html, actions/events, the goal tree,
presentation, input snapshots and all stage records.
Presentation defaults to the labeler's client/model/service. Saved config settings apply.
Use --resume with the same input and model settings to continue an interrupted run.
`;
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const identity = (value: unknown) => digest(JSON.stringify(value));
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
async function lines(path: string): Promise<unknown[]> {
  return (await readFile(path, 'utf8'))
    .split('\n')
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s) as unknown);
}
interface ModelChoice {
  client: AgentClient;
  model?: string | undefined;
  service?: string;
}

/** Offline composition root. Each existing stage owns its own durable recovery records. */
export async function runAnalysis(
  args: readonly string[],
  output: CliOutput,
  host: { signal?: AbortSignal; configuration?: UserConfig } = {},
): Promise<number> {
  const controller = new AbortController(),
    stop = () => controller.abort();
  const signal = host.signal
    ? AbortSignal.any([host.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let lock: string | undefined,
    directory: string | undefined,
    phase = 'inputs',
    exitCode = 1,
    verified = false;
  try {
    const parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          out: { type: 'string' },
          resume: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
          labeler: { type: 'string' },
          label_model: { type: 'string' },
          presentation_client: { type: 'string' },
          presentation_model: { type: 'string' },
          service: { type: 'string' },
          services: { type: 'string' },
          label_service: { type: 'string' },
          presentation_service: { type: 'string' },
          material: { type: 'string', multiple: true },
          standards_dir: { type: 'string' },
          rounds: { type: 'string', default: '3' },
          concurrency: { type: 'string', default: '3' },
          state_dir: { type: 'string' },
          retry_output_tokens: { type: 'string' },
        },
      }),
      v = parsed.values,
      [format, file] = parsed.positionals;
    if (v.help) {
      output.stdout(usage);
      return 0;
    }
    if (
      parsed.positionals.length !== 2 ||
      !file ||
      !v.out ||
      !['claude-code', 'codex'].includes(format!)
    ) {
      output.stderr(usage);
      return 2;
    }
    signal.throwIfAborted();
    const config = host.configuration ?? (await readConfig());
    const endpoints = v.services
      ? parseServices(await readFile(v.services, 'utf8'))
      : config.services;
    const services: Services = Object.create(null);
    const selected = (explicit: string | undefined, saved: string | undefined) =>
      explicit ?? v.service ?? saved ?? config.service;
    function choose(
      client: string,
      requested: string | undefined,
      service: string | undefined,
    ): ModelChoice {
      if (!['claude', 'codex', 'pi', 'cursor'].includes(client))
        throw new Error('Unsupported Agent client ' + client);
      if (service) {
        if (!Object.hasOwn(endpoints, service)) throw new Error('Unknown model service ' + service);
        const { baseURL, model, apiKey, type } = endpoints[service]!;
        if (!baseURL || !model || !apiKey) throw new Error('Incomplete model service ' + service);
        services[service] = { baseURL, model, apiKey, ...(type ? { type } : {}) };
      }
      const model = requested ?? (service ? services[service]!.model : undefined);
      if (model !== undefined && !model.trim()) throw new Error('Model override must not be empty');
      return {
        client: client as AgentClient,
        ...(model === undefined ? {} : { model }),
        ...(service ? { service } : {}),
      };
    }
    const labeler = choose(
      v.labeler ?? config.labeler ?? 'claude',
      v.label_model ?? config.label_model,
      selected(v.label_service, config.label_service),
    );
    const presenter = choose(
      v.presentation_client ?? labeler.client,
      v.presentation_model ?? (v.presentation_service ? undefined : labeler.model),
      v.presentation_service ?? labeler.service,
    );
    validateServiceBindings(services, [labeler, presenter]);
    const rounds = Number(v.rounds);
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10)
      throw new Error('rounds must be 1–10');
    presentationConfig({
      model: presenter.model,
      directory: 'preflight',
      concurrency: Number(v.concurrency),
      ...(v.retry_output_tokens ? { retryOutputTokens: Number(v.retry_output_tokens) } : {}),
    });

    // Freeze source bytes and reference documents before the first model call. Downstream
    // stages read these snapshots even if the originals change during this offline run.
    const inputPath = resolve(file),
      raw = await readFile(inputPath),
      standards = await readStandards(v.standards_dir);
    const inputs: Record<string, string | Uint8Array> = { 'inputs/session.jsonl': raw };
    for (const [name, text] of Object.entries(standards)) inputs['inputs/standards/' + name] = text;
    const materialNames = new Set<string>();
    for (const path of v.material ?? []) {
      const name = basename(path);
      if (materialNames.has(name)) throw new Error('Duplicate material ' + name);
      materialNames.add(name);
      inputs['inputs/materials/' + name] = await readFile(path, 'utf8');
    }
    const manifest = {
      version: 2,
      agentConfiguration: 'user-v1',
      workflow: 'ops',
      format,
      sourcePath: inputPath,
      engine: 'anyagent',
      labeler,
      presenter,
      inputHashes: Object.fromEntries(
        Object.entries(inputs).map(([name, bytes]) => [name, digest(bytes)]),
      ),
      serviceBindings: Object.fromEntries(
        Object.entries(services).map(([name, s]) => [
          name,
          { baseURL: s.baseURL, model: s.model, type: s.type ?? null },
        ]),
      ),
    };
    directory = resolve(v.out);
    // Never hide the native authentication/session store inside publishable run records.
    if (
      v.state_dir &&
      (resolve(v.state_dir) === directory || resolve(v.state_dir).startsWith(directory + '/'))
    )
      throw new Error('state_dir must be outside the analysis output directory');
    if (!v.resume) {
      await mkdir(dirname(directory), { recursive: true });
      await mkdir(directory);
    }
    const lockPath = join(directory, '.running');
    const handle = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new Error(
          'Analysis is locked: ' +
            lockPath +
            '. Stop its recorded process before removing a stale lock.',
          { cause: error },
        );
      throw error;
    });
    lock = lockPath;
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, started: new Date().toISOString() }),
      );
    } finally {
      await handle.close();
    }
    const manifestPath = join(directory, 'analysis.manifest.json');
    if (v.resume) {
      if (identity(JSON.parse(await readFile(manifestPath, 'utf8'))) !== identity(manifest))
        throw new Error(
          'Resume input, materials, standards or models differ from the saved analysis; use a new output directory',
        );
      for (const [name, expected] of Object.entries(manifest.inputHashes))
        if (digest(await readFile(join(directory, name))) !== expected)
          throw new Error('Archived input was changed: ' + name);
    } else {
      for (const [name, bytes] of Object.entries(inputs)) {
        const path = join(directory, name);
        await mkdir(dirname(path), { recursive: true });
        await writeText(path, bytes);
      }
      await writeJson(manifestPath, manifest);
    }
    verified = true;
    const state = async (status: string, extra: Record<string, unknown> = {}) =>
      writeJson(join(directory!, 'analysis.state.json'), { version: 1, phase, status, ...extra });
    const shared = { signal, configuration: { services } };
    const materialArgs = [...materialNames].flatMap((name) => [
      '--material',
      join(directory!, 'inputs/materials', name),
    ]);
    const stateArgs = v.state_dir ? ['--state_dir', resolve(v.state_dir)] : [];
    const goals = join(directory, 'session.goals.json'),
      actions = join(directory, 'session.actions.jsonl'),
      events = join(directory, 'session.events.jsonl');
    const presentation = join(directory, 'session.presentation.json'),
      html = join(directory, 'session.html');
    const goalsDirectory = join(directory, 'goals'),
      presentationDirectory = join(directory, 'presentation');
    phase = 'goals';
    await state('running');
    signal.throwIfAborted();
    output.stderr('Extracting actions, labeling goals batch by batch and naming the boxes…\n');
    exitCode = await runGoalAnalysis(
      [
        format!,
        join(directory, 'inputs/session.jsonl'),
        '--out',
        goals,
        '--run_dir',
        goalsDirectory,
        '--standards_dir',
        join(directory, 'inputs/standards'),
        '--engine',
        'anyagent',
        '--finish',
        '--rounds',
        String(rounds),
        '--labeler',
        labeler.client,
        ...(labeler.model === undefined ? [] : ['--label_model', labeler.model]),
        ...(labeler.service ? ['--label_service', labeler.service] : []),
        ...stateArgs,
        ...materialArgs,
        ...((await exists(join(goalsDirectory, 'manifest.json'))) ? ['--resume'] : []),
      ],
      { stderr: (s) => output.stderr(s), stdout: (s) => output.stderr('Goals: ' + s) },
      shared,
    );
    if (exitCode !== 0)
      throw new Error(
        'Goal analysis did not pass; see goals/ and resume after resolving the failure',
      );
    exitCode = 1;
    signal.throwIfAborted();
    if (!(await exists(goals)))
      throw new Error('No extractable actions were found in the input log');
    const check = JSON.parse(
      await readFile(join(directory, 'session.goals.check.json'), 'utf8'),
    ) as { accepted: boolean; finished: boolean };
    if (!check.accepted || !check.finished)
      throw new Error(
        'A finished goal snapshot that passes the checks is required before presentation',
      );
    const snapshot = parseGoalSnapshot(JSON.parse(await readFile(goals, 'utf8')) as unknown);
    const actionData = parseActions(await lines(actions)),
      eventData = parseEvents(await lines(events));
    phase = 'presentation';
    await state('running', { actions: actionData.length, revision: snapshot.revision });
    output.stderr('Generating three-turn detail cards and the offline HTML page…\n');
    exitCode = await runPresentation(
      [
        goals,
        '--actions',
        actions,
        '--events',
        events,
        '--display',
        join(directory, 'session.goals.display.json'),
        '--out',
        presentation,
        '--html',
        html,
        '--run_dir',
        presentationDirectory,
        '--client',
        presenter.client,
        ...(presenter.model === undefined ? [] : ['--model', presenter.model]),
        '--concurrency',
        v.concurrency!,
        ...(presenter.service ? ['--service', presenter.service] : []),
        ...stateArgs,
        ...materialArgs,
        ...(v.retry_output_tokens ? ['--retry_output_tokens', v.retry_output_tokens] : []),
        ...((await exists(join(presentationDirectory, 'manifest.json'))) ? ['--resume'] : []),
      ],
      { stderr: (s) => output.stderr(s), stdout: (s) => output.stderr('Presentation: ' + s) },
      shared,
    );
    if (exitCode !== 0)
      throw new Error(
        'Presentation or HTML export did not complete; see presentation/ and use --resume',
      );
    exitCode = 1;
    signal.throwIfAborted();
    const final = parsePresentation(
      JSON.parse(await readFile(presentation, 'utf8')) as unknown,
      snapshot,
    );
    const hashes: Record<string, string> = {};
    for (const path of [goals, actions, events, presentation, html])
      hashes[basename(path)] = digest(await readFile(path));
    const report = {
      completed: true,
      output: html,
      runDirectory: directory,
      sessionId: snapshot.sessionId,
      actions: actionData.length,
      events: eventData.length,
      batches: snapshot.revision,
      goals: snapshot.goals.length,
      constraints: snapshot.constraints.length,
      cards: final.nodes.length,
      detailRounds: 3,
      models: { labeler, presenter },
      hashes,
      records: {
        goals: 'goals/',
        presentation: 'presentation/',
        goalReport: 'session.goals.md',
        presentationReport: 'presentation/report.json',
      },
    };
    await writeJson(join(directory, 'analysis.report.json'), report);
    phase = 'complete';
    await state('complete', { output: html });
    output.stdout(JSON.stringify(report) + '\n');
    return 0;
  } catch (error) {
    const code = signal.aborted ? 130 : exitCode;
    if (verified && directory)
      await writeJson(join(directory, 'analysis.state.json'), {
        version: 1,
        phase,
        status: code === 130 ? 'cancelled' : 'failed',
        exitCode: code,
      }).catch(() => {});
    if (!signal.aborted)
      output.stderr(
        'TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n',
      );
    return code;
  } finally {
    controller.abort();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (lock) await unlink(lock);
  }
}
