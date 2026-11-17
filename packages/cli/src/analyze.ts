import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, open, unlink } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GoalRun, writeJson, writeText, type GoalRunView } from './goal-run.js';
import { parseArgs } from 'node:util';
import { type SessionStageContext } from '@tracemetis/runtime';
import {
  AnyAgentModelProvider,
  parseServices,
  validateServices,
  type Services,
  type AgentClient,
} from '@tracemetis/model-anyagent';
import { CliModelProvider } from '@tracemetis/model-cli';
import { readConfig, type UserConfig } from './config.js';
import { readStandards, goalStandards } from './standards.js';
import { goalReport, incrementalReport } from './goal-report.js';
import { savedJson, recoveredCalls, callSummary, type CallSummary } from './goal-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import type { CliOutput } from './index.js';

type Role = 'labeler' | 'namer';
const clients = { anyagent: ['claude', 'codex', 'pi', 'cursor'], cli: ['claude', 'codex'] };

function serviceHash(bindings: unknown[]) {
  return createHash('sha256').update(JSON.stringify(bindings)).digest('hex');
}

export async function runGoalAnalysis(
  args: readonly string[],
  output: CliOutput,
  host: { signal?: AbortSignal; configuration?: UserConfig } = {},
): Promise<number> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = host.signal
    ? AbortSignal.any([host.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let lock: string | undefined;
  const agentProviders: AnyAgentModelProvider[] = [];
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        resume: { type: 'boolean' },
        finish: { type: 'boolean' },
        watch: { type: 'boolean' },
        poll_ms: { type: 'string', default: '1000' },
        material: { type: 'string', multiple: true },
        out: { type: 'string' },
        run_dir: { type: 'string' },
        standards_dir: { type: 'string' },
        state_dir: { type: 'string' },
        labeler: { type: 'string' },
        label_model: { type: 'string' },
        engine: { type: 'string' },
        service: { type: 'string' },
        services: { type: 'string' },
        label_service: { type: 'string' },
        rounds: { type: 'string', default: '3' },
        no_names: { type: 'boolean' },
      },
    });
    const [format, input] = parsed.positionals;
    const flags = parsed.values;
    const config = host.configuration ?? (await readConfig());
    const engine = flags.engine ?? config.engine ?? 'anyagent';
    const labelService =
      flags.label_service ??
      flags.service ??
      (engine === 'anyagent' ? (config.label_service ?? config.service) : undefined);
    if (engine !== 'anyagent' && (flags.services || flags.service || flags.label_service))
      throw new Error('Model services require --engine anyagent');
    const endpoints = flags.services
      ? parseServices(await readFile(flags.services, 'utf8'))
      : config.services;
    const services: Services = Object.create(null);
    if (labelService) {
      if (!Object.hasOwn(endpoints, labelService))
        throw new Error('Unknown model service ' + labelService);
      const { baseURL, model, apiKey, type } = endpoints[labelService]!;
      if (!baseURL || !model || !apiKey)
        throw new Error(
          'Incomplete model service ' +
            labelService +
            '. Set baseURL, model and apiKey or apiKeyEnv.',
        );
      services[labelService] = { baseURL, model, apiKey, ...(type ? { type } : {}) };
    }
    validateServices(services);
    const labeler = flags.labeler ?? config.labeler ?? 'claude';
    const labelModel =
      flags.label_model ??
      config.label_model ??
      (labelService ? services[labelService]?.model : undefined);
    const rounds = Number(flags.rounds);
    const pollMs = Number(flags.poll_ms);
    if (
      parsed.positionals.length !== 2 ||
      !input ||
      !flags.out ||
      (labelModel !== undefined && !labelModel.trim()) ||
      (flags.resume && !flags.run_dir) ||
      (flags.watch && flags.finish) ||
      !Number.isSafeInteger(pollMs) ||
      pollMs < 1 ||
      (engine !== 'cli' && engine !== 'anyagent') ||
      (format !== 'claude-code' && format !== 'codex') ||
      !clients[engine].includes(labeler) ||
      !Number.isSafeInteger(rounds) ||
      rounds < 1 ||
      rounds > 10
    ) {
      output.stderr(
        'Usage: tracemetis analyze-goals <claude-code|codex> <trace.jsonl> --out <session.goals.json> [--standards_dir <repo>] [--label_model <model>] [--engine cli|anyagent] [--service <name>] [--services <file>] [--label_service <name>] [--labeler claude|codex|pi|cursor] [--watch | --finish] [--material <reference.md>] [--rounds 3] [--no_names] [--run_dir <directory>] [--state_dir <directory>] [--resume]\n',
      );
      return 2;
    }
    const out = resolve(flags.out);
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const runDirectory = resolve(flags.run_dir ?? join(dirname(out), 'goal-runs', stamp));
    // Refuse to overwrite a prior run: raw calls and rounds are the audit trail.
    await mkdir(dirname(runDirectory), { recursive: true });
    if (!flags.resume) await mkdir(runDirectory);
    const lockPath = join(runDirectory, '.running');
    const handle = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new Error(
          'Goal run is locked: ' +
            lockPath +
            '. Stop the owning process before removing a stale lock.',
        );
      throw error;
    });
    lock = lockPath;
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, started: stamp }) + '\n');
    } finally {
      await handle.close();
    }
    const inputPath = resolve(input);
    const materials: Record<string, string> = Object.create(null);
    for (const path of flags.material ?? []) {
      const name = basename(path);
      if (Object.hasOwn(materials, name))
        throw new Error('Duplicate reference document name ' + name);
      materials[name] = await readFile(path, 'utf8');
    }
    const { system, names } = goalStandards(await readStandards(flags.standards_dir), materials);
    const naming = !flags.no_names;
    // Each budget applies to one caller: the user-turn and labeler calls of a batch, or its naming.
    const context: SessionStageContext = {
      runId: 'goals/' + stamp,
      sessionId: '',
      revision: 1,
      locale: 'zh-CN',
      signal,
      budget: {
        maxModelCalls: 40,
        maxInputTokens: 4_000_000,
        maxOutputTokens: 400_000,
        maxRepairRounds: rounds - 1,
      },
    };
    const calls: CallSummary[] = [];
    let sequence = 0;
    let callDirectory = runDirectory;
    const prefixes = new WeakMap<object, string>();
    const provider = (client: AgentClient, role: Role) => {
      if (engine === 'anyagent') {
        const agent = new AnyAgentModelProvider({
          client,
          role,
          services,
          ...(flags.state_dir ? { stateDirectory: resolve(flags.state_dir) } : {}),
          ...(labelService ? { service: labelService } : {}),
          async onStart(request, prompt) {
            const prefix = join(callDirectory, String(++sequence).padStart(2, '0') + '-' + role);
            prefixes.set(request, prefix);
            await writeFile(
              prefix + '.request.json',
              JSON.stringify({ ...request, sdkPrompt: prompt }, null, 2) + '\n',
            );
          },
          async onResult(call, content, request) {
            const prefix = prefixes.get(request)!;
            await writeFile(prefix + '.agent.json', JSON.stringify(call, null, 2) + '\n');
            if (call.status !== 'completed') return;
            const { inputTokens, outputTokens, reportedModel } = call;
            const model = reportedModel ?? request.model;
            const response = { model, inputTokens, outputTokens, content };
            const summary: CallSummary = {
              ...call,
              engine: 'anyagent',
              reportedModel: model,
              response: {
                model,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
              },
            };
            calls.push(summary);
            await writeFile(prefix + '.usage.json', JSON.stringify(summary, null, 2) + '\n');
            await writeFile(prefix + '.response.json', JSON.stringify(response, null, 2) + '\n');
            output.stderr(
              `${role} ${model ?? '(backend default; model not reported)'} ${call.sessionId} input=${inputTokens} output=${outputTokens}\n`,
            );
          },
        });
        agentProviders.push(agent);
        return agent;
      }
      return new CliModelProvider({
        client: client as 'claude' | 'codex',
        async onRawOutput(raw, request) {
          const prefix = join(callDirectory, `${String(++sequence).padStart(2, '0')}-${role}`);
          prefixes.set(request, prefix);
          await writeFile(prefix + '.request.json', JSON.stringify(request, null, 2) + '\n');
          await writeFile(prefix + '.raw.jsonl', raw);
        },
        async onCall(call, request) {
          const summary = callSummary(call);
          calls.push(summary);
          const prefix = prefixes.get(request)!;
          await writeFile(prefix + '.usage.json', JSON.stringify(summary, null, 2) + '\n');
          await writeFile(prefix + '.response.json', JSON.stringify(call.response, null, 2) + '\n');
          output.stderr(
            `${role}: ${call.reportedModel}, ${Math.round(call.elapsedMs / 1000)}s, input=${call.response.inputTokens}, output=${call.response.outputTokens}\n`,
          );
        },
      });
    };
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifest = {
      version: 3,
      agentConfiguration: 'user-v1',
      workflow: 'ops',
      format,
      inputPath,
      engine,
      labelService: labelService ?? null,
      serviceHash: serviceHash(
        [labelService].map((name) => {
          if (!name) return null;
          const { baseURL, model, type } = services[name]!;
          return { baseURL, model, type: type ?? 'openai-compatible' };
        }),
      ),
      labeler: { client: labeler, model: labelModel ?? null },
      rounds,
      naming,
      materials: Object.fromEntries(
        Object.entries(materials).map(([name, content]) => [name, digest(content)]),
      ),
      systemHash: digest(system),
      namesHash: digest(names),
    };
    if (flags.resume) {
      if (!isDeepStrictEqual(await savedJson(join(runDirectory, 'manifest.json')), manifest))
        throw new Error('Resumed source, materials, standards or models do not match manifest');
      for (const name of await readdir(runDirectory))
        if (name.startsWith('batch-'))
          calls.push(...(await recoveredCalls(join(runDirectory, name), labeler as AgentClient)));
    } else {
      await writeJson(join(runDirectory, 'manifest.json'), manifest);
      await writeFile(join(runDirectory, 'system.md'), system);
      await writeFile(join(runDirectory, 'NAMES.md'), names);
    }
    const stem = out.endsWith('.json') ? out.slice(0, -5) : out;
    const base = basename(out).replace(/\.goals\.json$/, '');
    await mkdir(dirname(out), { recursive: true });
    let publishedBatch = '';
    let publishedStatus = '';
    async function publish(view: GoalRunView) {
      const last = view.batches.at(-1);
      const status = {
        output: last ? out : null,
        runDirectory,
        finished: view.checkpoint.finished,
        revision: last?.result.snapshot.revision ?? 0,
        accepted: last?.result.accepted ?? null,
        observedActions: view.observedActions,
        actions: last?.input.actions.length ?? 0,
        bufferedActions: view.bufferedActions,
        batches: view.batches.length,
        goals: last?.result.snapshot.goals.length ?? 0,
        rounds: last?.result.rounds.length ?? 0,
      };
      const ranges = view.batches.map((b) => b.record);
      if (last && publishedBatch !== last.record.directory + ':' + view.checkpoint.finished) {
        const {
          result,
          input: { actions },
        } = last;
        const inputHash = last.input.inputHash ?? '';
        await writeJson(out, result.snapshot);
        await writeJson(stem + '.display.json', last.display);
        await writeJson(stem + '.labels.json', result.state.labels);
        await writeJson(stem + '.check.json', {
          accepted: result.accepted,
          finished: view.checkpoint.finished,
          batches: view.batches.map((b) => ({
            ...b.record,
            accepted: b.result.accepted,
            rounds: b.result.rounds.length,
            issues: b.result.issues,
            warnings: b.result.warnings,
          })),
          provenance: { runDirectory, inputHash, labeler: labelModel ?? null },
          rounds: result.rounds,
          calls,
        });
        await writeFile(
          stem + '.md',
          goalReport(result.snapshot, actions, result, last.display, {
            runDirectory,
            inputHash,
            labeler: labelModel ?? '系统默认（实际模型见调用记录）',
            engine: engine === 'anyagent' ? 'anyagent' : 'cli',
          }) +
            incrementalReport(
              ranges,
              view.batches.map((b) => b.result),
              runDirectory,
              dirname(out),
            ),
        );
        const lines = actions.map((a) => JSON.stringify(a)).join('\n') + '\n';
        await writeText(join(dirname(out), base + '.actions.jsonl'), lines);
        await writeText(join(runDirectory, 'actions.jsonl'), lines);
        await writeText(
          join(dirname(out), base + '.events.jsonl'),
          last.input.events.map((e) => JSON.stringify(e)).join('\n') + '\n',
        );
        publishedBatch = last.record.directory + ':' + view.checkpoint.finished;
      }
      if (JSON.stringify(status) !== publishedStatus) {
        await writeJson(join(runDirectory, 'batches.json'), ranges);
        await writeJson(stem + '.state.json', {
          ...status,
          progress: last?.result.state.progress ?? {},
        });
        output.stdout(JSON.stringify(status) + '\n');
        publishedStatus = JSON.stringify(status);
      }
    }
    const run = await GoalRun.open({
      directory: runDirectory,
      input: inputPath,
      format,
      context,
      onUpdate: publish,
      models(directory, actions, events) {
        callDirectory = directory;
        sequence = 0;
        output.stderr(`Analyzing ${actions.length} observed actions. Records: ${directory}\n`);
        const byId = new Map(events.map((e) => [e.id, e]));
        const sources = Object.fromEntries(
          actions.map((a) => [a.id, byId.get(a.eventIds[0]!)!.source]),
        );
        return {
          labeler: {
            provider: provider(labeler as AgentClient, 'labeler'),
            model: labelModel,
            system,
            maxOutputTokens: 64_000,
            actionSources: sources,
            fixRounds: rounds - 1,
            attempts: 4,
          },
          ...(naming
            ? {
                namer: {
                  provider: provider(labeler as AgentClient, 'namer'),
                  model: labelModel,
                  spec: names,
                  maxOutputTokens: 16_000,
                  attempts: 4,
                },
              }
            : {}),
          async close() {
            await Promise.all(agentProviders.splice(0).map((p) => p.close()));
          },
        };
      },
    });
    do {
      await run.update(flags.finish ?? false);
      if (flags.watch) await delay(pollMs, undefined, { signal });
    } while (flags.watch);
    return run.view.batches.at(-1)?.result.accepted === false ? 1 : 0;
  } catch (error) {
    if (signal.aborted) return 130;
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    try {
      await Promise.all(agentProviders.map((p) => p.close()));
    } finally {
      if (lock) await unlink(lock);
    }
  }
}
