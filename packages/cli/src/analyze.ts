import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, open, unlink } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GoalRun, writeJson, type GoalRunView } from './goal-run.js';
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
import { readConfig } from './config.js';
import { goalReport, incrementalReport } from './goal-report.js';
import { savedJson, recoveredCalls, callSummary, type CallSummary } from './goal-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import type { CliOutput } from './index.js';

function serviceHash(bindings: unknown[]) {
  return createHash('sha256').update(JSON.stringify(bindings)).digest('hex');
}

export async function runGoalAnalysis(
  args: readonly string[],
  output: CliOutput,
  host: { signal?: AbortSignal } = {},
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
        labeler: { type: 'string' },
        label_model: { type: 'string' },
        reviewer: { type: 'string' },
        review_model: { type: 'string' },
        engine: { type: 'string' },
        service: { type: 'string' },
        services: { type: 'string' },
        label_service: { type: 'string' },
        review_service: { type: 'string' },
        rounds: { type: 'string', default: '3' },
      },
    });
    const [format, input] = parsed.positionals;
    const flags = parsed.values;
    const config = await readConfig();
    const engine = flags.engine ?? config.engine ?? 'cli';
    const selected = (explicit: string | undefined, saved: string | undefined) =>
      explicit ?? flags.service ?? (engine === 'anyagent' ? (saved ?? config.service) : undefined);
    const labelService = selected(flags.label_service, config.label_service);
    const reviewService = selected(flags.review_service, config.review_service);
    if (
      engine !== 'anyagent' &&
      (flags.services || flags.service || flags.label_service || flags.review_service)
    )
      throw new Error('Model services require --engine anyagent');
    const endpoints = flags.services
      ? parseServices(await readFile(flags.services, 'utf8'))
      : config.services;
    const services: Services = Object.create(null);
    for (const name of new Set([labelService, reviewService])) {
      if (!name) continue;
      if (!Object.hasOwn(endpoints, name)) throw new Error('Unknown model service ' + name);
      const { baseURL, model, apiKey, type } = endpoints[name]!;
      if (!baseURL || !model || !apiKey)
        throw new Error(
          'Incomplete model service ' + name + '. Set baseURL, model and apiKey or apiKeyEnv.',
        );
      services[name] = { baseURL, model, apiKey, ...(type ? { type } : {}) };
    }
    validateServices(services);
    const v = {
      ...flags,
      engine,
      label_service: labelService,
      review_service: reviewService,
      labeler: flags.labeler ?? config.labeler ?? 'claude',
      reviewer: flags.reviewer ?? config.reviewer ?? 'codex',
      label_model:
        flags.label_model ??
        config.label_model ??
        (labelService ? services[labelService]?.model : undefined),
      review_model:
        flags.review_model ??
        config.review_model ??
        (reviewService ? services[reviewService]?.model : undefined),
    };
    const rounds = Number(v.rounds);
    const pollMs = Number(v.poll_ms);
    if (
      parsed.positionals.length !== 2 ||
      !input ||
      !v.out ||
      !v.label_model ||
      !v.review_model ||
      !v.standards_dir ||
      (v.resume && !v.run_dir) ||
      (v.watch && v.finish) ||
      !Number.isSafeInteger(pollMs) ||
      pollMs < 1 ||
      !['cli', 'anyagent'].includes(v.engine!) ||
      (format !== 'claude-code' && format !== 'codex') ||
      !(
        v.engine === 'anyagent' ? ['claude', 'codex', 'pi', 'cursor'] : ['claude', 'codex']
      ).includes(v.labeler!) ||
      !(
        v.engine === 'anyagent' ? ['claude', 'codex', 'pi', 'cursor'] : ['claude', 'codex']
      ).includes(v.reviewer!) ||
      !Number.isSafeInteger(rounds) ||
      rounds < 1 ||
      rounds > 10
    ) {
      output.stderr(
        'Usage: tracemetis analyze-goals <claude-code|codex> <trace.jsonl> --out <session.goals.json> --standards_dir <repo> [--label_model <model>] [--review_model <model>] [--engine cli|anyagent] [--service <name>] [--services <file>] [--label_service <name>] [--review_service <name>] [--labeler claude|codex|pi|cursor] [--reviewer claude|codex|pi|cursor] [--watch | --finish] [--material <reference.md>] [--rounds 3] [--run_dir <directory>] [--resume]\n',
      );
      return 2;
    }
    const out = resolve(v.out);
    const standardsDir = resolve(v.standards_dir);
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const runDirectory = resolve(v.run_dir ?? join(dirname(out), 'goal-runs', stamp));
    // Refuse to overwrite a prior run: raw calls/rounds are the audit trail.
    await mkdir(dirname(runDirectory), { recursive: true });
    if (!v.resume) await mkdir(runDirectory);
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
    const definition = await readFile(join(standardsDir, 'GOAL_DEFINITION.md'), 'utf8');
    const requirements = (
      await readFile(join(standardsDir, 'skills/trace-goal-labeling/REQUIREMENTS.md'), 'utf8')
    ).split('## 输出格式')[0]!;
    const check = (
      await readFile(join(standardsDir, 'skills/trace-goal-labeling/CHECK.md'), 'utf8')
    ).split('## 输出')[0]!;
    const incrementalRules = await readFile(
      join(standardsDir, 'incremental/INCREMENTAL.md'),
      'utf8',
    );
    const standards = [definition, requirements, incrementalRules].filter(Boolean).join('\n\n');
    const materials: Record<string, string> = Object.create(null);
    for (const path of v.material ?? []) {
      const name = basename(path);
      if (Object.hasOwn(materials, name))
        throw new Error('Duplicate reference document name ' + name);
      materials[name] = await readFile(path, 'utf8');
    }
    const context: SessionStageContext = {
      runId: 'goals/' + stamp,
      sessionId: '',
      revision: 1,
      locale: 'zh-CN',
      signal,
      budget: {
        maxModelCalls: rounds * 4,
        maxInputTokens: 600_000,
        maxOutputTokens: 200_000,
        maxRepairRounds: rounds - 1,
      },
    };
    const calls: CallSummary[] = [];
    let sequence = 0;
    let callDirectory = runDirectory;
    const prefixes = new WeakMap<object, string>();
    const provider = (client: AgentClient, role: 'labeler' | 'reviewer') => {
      if (v.engine === 'anyagent') {
        const service = role === 'labeler' ? v.label_service : v.review_service;
        const agent = new AnyAgentModelProvider({
          client,
          role,
          services,
          ...(service ? { service } : {}),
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
              `${role} ${model} ${call.sessionId} input=${inputTokens} output=${outputTokens}\n`,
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
    const manifest = {
      version: 2,
      format,
      inputPath,
      engine,
      labelService: labelService ?? null,
      reviewService: reviewService ?? null,
      serviceHash: serviceHash(
        [labelService, reviewService].map((name) => {
          if (!name) return null;
          const { baseURL, model, type } = services[name]!;
          return { baseURL, model, type: type ?? 'openai-compatible' };
        }),
      ),
      labeler: { client: v.labeler, model: v.label_model },
      reviewer: { client: v.reviewer, model: v.review_model },
      materials: Object.fromEntries(
        Object.entries(materials).map(([name, content]) => [
          name,
          createHash('sha256').update(content).digest('hex'),
        ]),
      ),
      standardsHash: createHash('sha256').update(standards).digest('hex'),
      reviewStandardsHash: createHash('sha256').update(`${standards}\n\n${check}`).digest('hex'),
    };
    if (v.resume) {
      if (!isDeepStrictEqual(await savedJson(join(runDirectory, 'manifest.json')), manifest))
        throw new Error('Resumed source, materials, standards or models do not match manifest');
      for (const name of await readdir(runDirectory))
        if (name.startsWith('batch-'))
          calls.push(
            ...(await recoveredCalls(join(runDirectory, name), {
              labeler: v.labeler as AgentClient,
              reviewer: v.reviewer as AgentClient,
            })),
          );
    } else {
      await writeJson(join(runDirectory, 'manifest.json'), manifest);
      await writeFile(join(runDirectory, 'standards.md'), standards);
      await writeFile(join(runDirectory, 'review-standards.md'), `${standards}\n\n${check}`);
    }
    const independence =
      v.labeler !== v.reviewer
        ? '标注与核查来自不同客户端、不同请求上下文；模型身份按客户端报告，未额外认证网关后端。'
        : '标注与核查使用隔离请求上下文；同家族模型核查不构成模型层面的独立性。';
    const stem = out.endsWith('.json') ? out.slice(0, -5) : out;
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
        await writeJson(stem + '.check.json', {
          accepted: result.accepted,
          finished: view.checkpoint.finished,
          batches: view.batches.map((b) => ({
            ...b.record,
            accepted: b.result.accepted,
            rounds: b.result.rounds.length,
            issues: b.result.rounds.at(-1)!.issues,
          })),
          semanticReview: result.semanticReview,
          provenance: {
            runDirectory,
            inputHash,
            labeler: v.label_model,
            reviewer: v.review_model,
            independence,
          },
          rounds: result.rounds.map((r) => ({ ...r, snapshot: undefined })),
          calls,
        });
        await writeFile(
          stem + '.md',
          goalReport(result.snapshot, actions, result, {
            runDirectory,
            inputHash,
            labeler: v.label_model!,
            reviewer: v.review_model!,
            independence,
            engine: v.engine === 'anyagent' ? 'anyagent' : 'cli',
          }) +
            incrementalReport(
              ranges,
              view.batches.map((b) => b.result),
              runDirectory,
              dirname(out),
            ),
        );
        const lines = actions.map((a) => JSON.stringify(a)).join('\n') + '\n';
        await writeFile(
          join(dirname(out), basename(out).replace(/\.goals\.json$/, '') + '.actions.jsonl'),
          lines,
        );
        await writeFile(join(runDirectory, 'actions.jsonl'), lines);
        publishedBatch = last.record.directory + ':' + view.checkpoint.finished;
      }
      if (JSON.stringify(status) !== publishedStatus) {
        await writeJson(join(runDirectory, 'batches.json'), ranges);
        await writeJson(stem + '.state.json', {
          ...status,
          progress: last?.result.state.progress ?? {},
          pending: last?.result.state.pending ?? {},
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
      rounds,
      materials,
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
            provider: provider(v.labeler as AgentClient, 'labeler'),
            model: v.label_model!,
            standards,
            maxOutputTokens: 64_000,
            actionSources: sources,
          },
          reviewer: {
            provider: provider(v.reviewer as AgentClient, 'reviewer'),
            model: v.review_model!,
            standards: `${standards}\n\n${check}`,
            maxOutputTokens: 12_000,
          },
          async close() {
            await Promise.all(agentProviders.splice(0).map((p) => p.close()));
          },
        };
      },
    });
    do {
      await run.update(v.finish ?? false);
      if (v.watch) await delay(pollMs, undefined, { signal });
    } while (v.watch);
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
