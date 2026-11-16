import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  checkGoals,
  parseGoalSnapshot,
  type GoalBatchResult,
  type SessionStageContext,
  type Action,
} from '@tracemetis/runtime';
import type { CliModelCall } from '@tracemetis/model-cli';

export async function savedJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}
export async function restoreBatch(
  directory: string,
  prefix: readonly Action[],
  context: SessionStageContext,
  from: number,
): Promise<GoalBatchResult | undefined> {
  type Round = GoalBatchResult['rounds'][number];
  let saved: { from: number; to: number; accepted: boolean; rounds: Omit<Round, 'snapshot'>[] };
  try {
    saved = await savedJson(join(directory, 'check.json'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const snapshot = parseGoalSnapshot(await savedJson(join(directory, 'snapshot.json')));
  if (
    saved.from !== from ||
    saved.to !== prefix.length ||
    checkGoals(snapshot, prefix, context).length ||
    snapshot.assignments.some((a, i) => a.actionId !== prefix[i]?.id)
  )
    throw new Error('Invalid checkpoint ' + directory);
  const rounds = await Promise.all(
    saved.rounds.map(async (r, i) => ({
      ...r,
      snapshot: parseGoalSnapshot(
        await savedJson(join(directory, 'round-' + (i + 1), 'snapshot.json')),
      ),
    })),
  );
  const final = rounds.at(-1);
  if (
    !final ||
    final.ruleIssues.length ||
    final.semanticReview !== 'performed' ||
    saved.accepted !== !final.issues.some((v) => v.severity === 'error') ||
    JSON.stringify(final.snapshot) !== JSON.stringify(snapshot)
  )
    throw new Error('Invalid checkpoint review ' + directory);
  return {
    snapshot,
    rounds,
    semanticReview: 'performed',
    accepted: saved.accepted,
    outstanding: final.issues,
    state: await savedJson(join(directory, 'state.json')),
    diff: await savedJson(join(directory, 'diff.json')),
    changes: await savedJson(join(directory, 'changes.json')),
  };
}
export type CallSummary = Omit<CliModelCall, 'rawOutput' | 'elapsedMs' | 'response'> & {
  elapsedMs: number | null;
  engine?: 'anyagent';
  sessionId?: string;
  nativeSessionId?: string;
  runId?: string;
  identitySource: string;
  response: Omit<CliModelCall['response'], 'content'>;
};
export function callSummary(call: CliModelCall): CallSummary {
  const { model, inputTokens, outputTokens } = call.response;
  return {
    client: call.client,
    requestedModel: call.requestedModel,
    reportedModel: call.reportedModel,
    elapsedMs: call.elapsedMs,
    identitySource: call.client === 'codex' ? 'requested' : 'reported',
    response: {
      model,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
  };
}
export async function recoveredCalls(
  directory: string,
  clients: { labeler: 'claude' | 'codex'; reviewer: 'claude' | 'codex' },
): Promise<CallSummary[]> {
  const names = await readdir(directory);
  const calls: CallSummary[] = [];
  for (const name of names.filter((v) => v.endsWith('.response.json')).sort()) {
    const base = name.slice(0, -'.response.json'.length);
    if (names.includes(base + '.usage.json'))
      calls.push(await savedJson(join(directory, base + '.usage.json')));
    else {
      const { content, ...response } = await savedJson<CliModelCall['response']>(
        join(directory, name),
      );
      void content;
      const { model } = await savedJson<{ model: string }>(join(directory, base + '.request.json'));
      const client = base.endsWith('-labeler') ? clients.labeler : clients.reviewer;
      calls.push({
        client,
        requestedModel: model,
        reportedModel: response.model,
        identitySource: client === 'codex' ? 'requested' : 'reported',
        elapsedMs: null,
        response,
      });
    }
  }
  return calls;
}

/** Archived rejected attempts and their successors share one logical batch in the report. */
export async function batchWithRepairHistory(
  directory: string,
  runDirectory: string,
  batch: GoalBatchResult,
  prefix: readonly Action[],
  context: SessionStageContext,
  from: number,
): Promise<GoalBatchResult> {
  const history = [...batch.rounds];
  let current = directory;
  for (;;) {
    let meta: { repairSource?: string; roundOffset?: number };
    try {
      meta = await savedJson(join(current, 'attempt.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
    if (!meta.repairSource) break;
    const source = meta.repairSource;
    if (
      !source.startsWith(basename(directory) + '.rejected-') ||
      basename(source) !== source ||
      source.includes('\\')
    )
      throw new Error('Invalid final batch repair source');
    const archived = join(runDirectory, source);
    const saved = await restoreBatch(archived, prefix, context, from);
    if (
      !saved ||
      saved.accepted ||
      !Number.isSafeInteger(meta.roundOffset) ||
      meta.roundOffset! < saved.rounds.length
    )
      throw new Error('Invalid archived final batch');
    const prior = await savedJson<{ roundOffset?: number }>(join(archived, 'attempt.json'));
    if ((prior.roundOffset ?? 0) + saved.rounds.length !== meta.roundOffset)
      throw new Error('Inconsistent final batch repair round offset');
    history.unshift(...saved.rounds);
    current = archived;
  }
  return { ...batch, rounds: history.map((record, round) => ({ ...record, round })) };
}
