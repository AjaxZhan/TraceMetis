import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, readdir, open, unlink } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  analyzeGoals,
  analyzeGoalBatch,
  goalBatches,
  type GoalBatchResult,
  type GoalAnalysisResult,
  type TraceEvent,
  type SourceRef,
  type SessionStageContext,
} from '@tracemetis/runtime';
import { claudeCodeSource, codexSource, groupActions } from '@tracemetis/trajectory';
import { AnyAgentModelProvider, parseServices, type AgentClient } from '@tracemetis/model-anyagent';
import { CliModelProvider } from '@tracemetis/model-cli';
import { goalReport, incrementalReport } from './goal-report.js';
import {
  savedJson,
  restoreBatch,
  recoveredCalls,
  callSummary,
  type CallSummary,
} from './goal-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import type { CliOutput } from './index.js';

export async function runGoalAnalysis(args: readonly string[], output: CliOutput): Promise<number> {
  let lock: string | undefined;
  const agentProviders: AnyAgentModelProvider[] = [];
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        resume: { type: 'boolean' },
        mode: { type: 'string', default: 'incremental' },
        material: { type: 'string', multiple: true },
        out: { type: 'string' },
        run_dir: { type: 'string' },
        standards_dir: { type: 'string' },
        labeler: { type: 'string', default: 'claude' },
        label_model: { type: 'string' },
        reviewer: { type: 'string', default: 'codex' },
        review_model: { type: 'string' },
        engine: { type: 'string', default: 'cli' },
        services: { type: 'string' },
        label_service: { type: 'string' },
        review_service: { type: 'string' },
        rounds: { type: 'string', default: '3' },
      },
    });
    const [format, input] = parsed.positionals;
    const v = parsed.values;
    const rounds = Number(v.rounds);
    if (
      parsed.positionals.length !== 2 ||
      !input ||
      !v.out ||
      !v.label_model ||
      !v.review_model ||
      !v.standards_dir ||
      (v.resume && (!v.run_dir || v.mode !== 'incremental')) ||
      !['cli', 'anyagent'].includes(v.engine!) ||
      (v.engine === 'anyagent' && v.mode !== 'incremental') ||
      ((v.services || v.label_service || v.review_service) && v.engine !== 'anyagent') ||
      ((v.label_service || v.review_service) && !v.services) ||
      !['full', 'incremental'].includes(v.mode!) ||
      (format !== 'claude-code' && format !== 'codex') ||
      !['claude', 'codex'].includes(v.labeler!) ||
      !['claude', 'codex'].includes(v.reviewer!) ||
      !Number.isSafeInteger(rounds) ||
      rounds < 1 ||
      rounds > 10
    ) {
      output.stderr(
        'Usage: tracemetis analyze-goals <claude-code|codex> <trace.jsonl> --out <session.goals.json> --standards_dir <repo> --label_model <model> --review_model <model> [--engine cli|anyagent] [--services <file> --label_service <name> --review_service <name>] [--labeler claude|codex] [--reviewer claude|codex] [--mode incremental|full] [--material <reference.md>] [--rounds 3] [--run_dir <directory>] [--resume]\n',
      );
      return 2;
    }
    const services = v.services ? parseServices(await readFile(v.services, 'utf8')) : undefined;
    for (const name of [v.label_service, v.review_service])
      if (name && (!services || !Object.hasOwn(services, name)))
        throw new Error('Unknown model service ' + name);
    const out = resolve(v.out);
    const standardsDir = resolve(v.standards_dir);
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const runDirectory = resolve(v.run_dir ?? join(dirname(out), 'goal-runs', stamp));
    // Refuse to overwrite a prior run: raw calls/rounds are the audit trail.
    await mkdir(dirname(runDirectory), { recursive: true });
    if (!v.resume) await mkdir(runDirectory);
    const lockPath = join(runDirectory, '.running');
    const handle = await open(lockPath, 'wx');
    lock = lockPath;
    await handle.close();
    const inputPath = resolve(input);
    const inputHash = createHash('sha256')
      .update(await readFile(inputPath))
      .digest('hex');
    const definition = await readFile(join(standardsDir, 'GOAL_DEFINITION.md'), 'utf8');
    const requirements = (
      await readFile(join(standardsDir, 'skills/trace-goal-labeling/REQUIREMENTS.md'), 'utf8')
    ).split('## 输出格式')[0]!;
    const check = (
      await readFile(join(standardsDir, 'skills/trace-goal-labeling/CHECK.md'), 'utf8')
    ).split('## 输出')[0]!;
    const incremental = v.mode === 'incremental';
    const incrementalRules = incremental
      ? await readFile(join(standardsDir, 'incremental/INCREMENTAL.md'), 'utf8')
      : '';
    const standards = [definition, requirements, incrementalRules].filter(Boolean).join('\n\n');
    const materials: Record<string, string> = Object.create(null);
    for (const path of v.material ?? []) {
      const name = basename(path);
      if (Object.hasOwn(materials, name))
        throw new Error('Duplicate reference document name ' + name);
      materials[name] = await readFile(path, 'utf8');
    }
    if (!incremental && Object.keys(materials).length)
      throw new Error('--material requires incremental mode');
    const context: SessionStageContext = {
      runId: 'goals/' + stamp,
      sessionId: '',
      revision: 1,
      locale: 'zh-CN',
      signal: AbortSignal.timeout(3_600_000),
      budget: {
        maxModelCalls: incremental ? rounds * 4 : rounds * 3 + 2,
        maxInputTokens: 600_000,
        maxOutputTokens: 200_000,
        maxRepairRounds: rounds - 1,
      },
    };
    const events: TraceEvent[] = [];
    for await (const batch of (format === 'claude-code' ? claudeCodeSource : codexSource).read(
      { uri: pathToFileURL(inputPath).href, locator: 'file' },
      context,
    ))
      events.push(...batch.events);
    const sessions = new Set(events.map((e) => e.sessionId));
    if (sessions.size !== 1)
      throw new Error('analyze-goals currently requires exactly one session');
    const sessionId = events[0]!.sessionId;
    const actions = groupActions(events);
    const sources: Record<string, SourceRef> = {};
    const byId = new Map(events.map((e) => [e.id, e]));
    for (const a of actions) sources[a.id] = byId.get(a.eventIds[0]!)!.source;
    if (!v.resume)
      await writeFile(
        join(runDirectory, 'actions.jsonl'),
        actions.map((a) => JSON.stringify(a)).join('\n') + '\n',
      );
    if (!v.resume) await writeFile(join(runDirectory, 'standards.md'), standards);
    if (!v.resume)
      await writeFile(join(runDirectory, 'review-standards.md'), `${standards}\n\n${check}`);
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
          ...(services ? { services } : {}),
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
        client,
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
      ...(v.engine === 'anyagent'
        ? {
            engine: 'anyagent',
            labelService: v.label_service ?? null,
            reviewService: v.review_service ?? null,
            serviceHash: createHash('sha256')
              .update(
                JSON.stringify(
                  [v.label_service, v.review_service].map((k) =>
                    k && services ? services[k] : null,
                  ),
                ),
              )
              .digest('hex'),
          }
        : {}),
      mode: v.mode,
      materials: Object.fromEntries(
        Object.entries(materials).map(([name, content]) => [
          name,
          createHash('sha256').update(content).digest('hex'),
        ]),
      ),
      inputPath,
      inputHash,
      actions: actions.length,
      labeler: { client: v.labeler, model: v.label_model },
      reviewer: { client: v.reviewer, model: v.review_model },
      rounds,
      previousSnapshot: null,
      historicalLabelsRead: false,
      standardsHash: createHash('sha256').update(standards).digest('hex'),
      reviewStandardsHash: createHash('sha256').update(`${standards}\n\n${check}`).digest('hex'),
    };
    if (v.resume) {
      const prior = await savedJson<typeof manifest>(join(runDirectory, 'manifest.json'));
      if (!isDeepStrictEqual(prior, { ...manifest, rounds: prior.rounds }))
        throw new Error('Resumed source, materials, standards or models do not match manifest');
    } else
      await writeFile(
        join(runDirectory, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
      );
    output.stderr(
      `${v.resume ? 'Resuming' : 'Fresh'} goal analysis: ${actions.length} actions, at most ${rounds} rounds. Records: ${runDirectory}\n`,
    );
    const models = {
      labeler: {
        provider: provider(v.labeler as 'claude' | 'codex', 'labeler'),
        model: v.label_model,
        standards,
        maxOutputTokens: 64_000,
        compactEvidence: true,
        actionSources: sources,
      },
      reviewer: {
        provider: provider(v.reviewer as 'claude' | 'codex', 'reviewer'),
        model: v.review_model,
        standards: `${standards}\n\n${check}`,
        maxOutputTokens: 12_000,
      },
    };
    const batches: GoalBatchResult[] = [];
    const ranges = goalBatches(actions);
    let result: GoalAnalysisResult;
    if (incremental) {
      if (
        v.resume &&
        !isDeepStrictEqual(await savedJson(join(runDirectory, 'batches.json')), ranges)
      )
        throw new Error('Batch plan changed');
      if (!v.resume)
        await writeFile(join(runDirectory, 'batches.json'), JSON.stringify(ranges, null, 2) + '\n');
      const eventIndex = new Map(events.map((e, i) => [e.id, i]));
      for (const [i, { from, to }] of ranges.entries()) {
        const directory = join(runDirectory, 'batch-' + String(i + 1).padStart(2, '0'));
        callDirectory = directory;
        sequence = 0;
        const last = to === actions.length;
        const visible = last ? events : events.slice(0, eventIndex.get(actions[to]!.id)!);
        const prefix = groupActions(visible);
        if (prefix.length !== to || prefix.some((a, i) => a.id !== actions[i]?.id))
          throw new Error('Unstable prefix action IDs');
        const runId =
          batches.at(-1)?.snapshot.runId ??
          (v.resume && i === 0
            ? await savedJson<{ runId: string }>(join(directory, 'snapshot.json'))
                .then((s) => s.runId)
                .catch((err: NodeJS.ErrnoException) => {
                  if (err.code !== 'ENOENT') throw err;
                  return context.runId;
                })
            : context.runId);
        const batchContext = {
          ...context,
          runId,
          sessionId,
          revision: i + 1,
          signal: AbortSignal.timeout(3_600_000),
        };
        if (v.resume) {
          const clients = {
            labeler: v.labeler as 'claude' | 'codex',
            reviewer: v.reviewer as 'claude' | 'codex',
          };
          const name = basename(directory);
          const existing = await readdir(runDirectory);
          for (const attempt of existing
            .filter((n) => n === name || n.startsWith(name + '.incomplete-'))
            .sort())
            calls.push(...(await recoveredCalls(join(runDirectory, attempt), clients)));
          if (existing.includes(name)) {
            const completed = await restoreBatch(directory, prefix, batchContext, from);
            if (completed) {
              batches.push(completed);
              continue;
            }
            await rename(directory, directory + '.incomplete-' + stamp);
          }
        }
        await mkdir(directory);
        await writeFile(
          join(directory, 'attempt.json'),
          JSON.stringify({ runId, from, to, roundLimit: rounds }, null, 2) + '\n',
        );
        const previous = batches.at(-1);
        output.stderr(`Batch ${i + 1}/${ranges.length}: actions ${from}–${to}\n`);
        const batch = await analyzeGoalBatch(prefix, visible, batchContext, {
          ...models,
          from,
          last,
          materials,
          ...(previous ? { previous } : {}),
          async onRound(record, candidate) {
            const dir = join(directory, 'round-' + (record.round + 1));
            await mkdir(dir);
            for (const [name, doc] of Object.entries({
              snapshot: record.snapshot,
              state: candidate.state,
              changes: candidate.changes,
              diff: candidate.diff,
              check: { ...record, snapshot: undefined },
            }))
              await writeFile(join(dir, name + '.json'), JSON.stringify(doc, null, 2) + '\n');
            output.stderr(
              `Batch ${i + 1} round ${record.round + 1}: rules=${record.ruleIssues.length}, semantic=${record.semanticIssues.length}\n`,
            );
          },
        });
        await Promise.all(agentProviders.map((provider) => provider.close()));
        if (batch.rounds.at(-1)!.ruleIssues.length || batch.semanticReview !== 'performed')
          throw new Error('Batch ' + (i + 1) + ' failed structural validation; see ' + directory);
        batches.push(batch);
        for (const [name, doc] of Object.entries({
          snapshot: batch.snapshot,
          state: batch.state,
          changes: batch.changes,
          diff: batch.diff,
          check: {
            from,
            to,
            accepted: batch.accepted,
            rounds: batch.rounds.map((r) => ({ ...r, snapshot: undefined })),
          },
        }))
          await writeFile(join(directory, name + '.json'), JSON.stringify(doc, null, 2) + '\n');
      }
      if (!batches.length) throw new Error('Cannot label an empty trajectory');
      result = batches.at(-1)!;
    } else
      result = await analyzeGoals(
        actions,
        { ...context, sessionId },
        {
          ...models,
          events,
          async onRound(record) {
            const directory = join(runDirectory, `round-${record.round + 1}`);
            await mkdir(directory);
            await writeFile(
              join(directory, 'snapshot.json'),
              JSON.stringify(record.snapshot, null, 2) + '\n',
            );
            await writeFile(
              join(directory, 'check.json'),
              JSON.stringify({ ...record, snapshot: undefined }, null, 2) + '\n',
            );
            output.stderr(
              `Round ${record.round + 1}: rules=${record.ruleIssues.length}, semantic=${record.semanticIssues.length}, review=${record.semanticReview}\n`,
            );
          },
        },
      );
    const independence =
      v.labeler !== v.reviewer
        ? '标注与核查来自不同客户端、不同请求上下文；模型身份按客户端报告，未额外认证网关后端。'
        : '标注与核查使用隔离请求上下文；同家族模型核查不构成模型层面的独立性。';
    const stem = out.endsWith('.json') ? out.slice(0, -5) : out;
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(result.snapshot, null, 2) + '\n');
    await writeFile(
      stem + '.check.json',
      JSON.stringify(
        {
          accepted: result.accepted,
          ...(incremental
            ? {
                batches: batches.map((b, i) => ({
                  ...ranges[i],
                  accepted: b.accepted,
                  rounds: b.rounds.length,
                  issues: b.rounds.at(-1)!.issues,
                })),
              }
            : {}),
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
        },
        null,
        2,
      ) + '\n',
    );
    await writeFile(
      stem + '.md',
      goalReport(result.snapshot, actions, result, {
        runDirectory,
        inputHash,
        labeler: v.label_model,
        reviewer: v.review_model,
        independence,
        engine: v.engine === 'anyagent' ? 'anyagent' : 'cli',
      }) + (incremental ? incrementalReport(ranges, batches, runDirectory, dirname(out)) : ''),
    );
    // Matching canonical actions are published next to the snapshot, never synthetic legacy IDs.
    await writeFile(
      join(dirname(out), basename(out).replace(/\.goals\.json$/, '') + '.actions.jsonl'),
      actions.map((a) => JSON.stringify(a)).join('\n') + '\n',
    );
    output.stdout(
      JSON.stringify({
        output: out,
        report: stem + '.md',
        runDirectory,
        accepted: result.accepted,
        actions: actions.length,
        ...(incremental ? { batches: batches.length } : {}),
        goals: result.snapshot.goals.length,
        rounds: result.rounds.length,
      }) + '\n',
    );
    return result.accepted ? 0 : 1;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    try {
      await Promise.all(agentProviders.map((provider) => provider.close()));
    } finally {
      if (lock) await unlink(lock);
    }
  }
}
