import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkGoals, parseGoalSnapshot, type Action } from '@tracemetis/runtime';
import type { CliOutput } from './index.js';

/** Offline candidate validation. Model-backed generation is exposed through analyzeGoals. */
export async function runGoals(args: readonly string[], output: CliOutput): Promise<number> {
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { candidate: { type: 'string' }, out: { type: 'string' } },
    });
    const [file] = parsed.positionals;
    if (
      parsed.positionals.length !== 1 ||
      !file ||
      !parsed.values.candidate ||
      !parsed.values.out
    ) {
      output.stderr(
        'Usage: tracemetis goals <actions.jsonl> --candidate <snapshot.json> --out <session.goals.json>\n',
      );
      return 2;
    }
    const rows: unknown[] = (await readFile(resolve(file), 'utf8'))
      .split('\n')
      .filter((s) => s.trim())
      .map((s) => JSON.parse(s) as unknown);
    for (const row of rows) {
      if (!row || typeof row !== 'object') throw new Error('Invalid action');
      const a = row as Record<string, unknown>;
      if (
        typeof a.id !== 'string' ||
        typeof a.sessionId !== 'string' ||
        typeof a.agentId !== 'string' ||
        typeof a.description !== 'string' ||
        !Array.isArray(a.eventIds) ||
        !a.eventIds.every((e) => typeof e === 'string') ||
        !['user', 'assistant', 'tool', 'agent'].includes(String(a.kind))
      )
        throw new Error('Invalid action');
    }
    const snapshot = parseGoalSnapshot(
      JSON.parse(await readFile(resolve(parsed.values.candidate), 'utf8')) as unknown,
    );
    const issues = checkGoals(snapshot, rows as Action[], {
      runId: snapshot.runId,
      sessionId: snapshot.sessionId,
      revision: snapshot.revision,
      locale: 'zh-CN',
      signal: new AbortController().signal,
      budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
    });
    if (issues.length) {
      output.stderr(JSON.stringify({ issues }, null, 2) + '\n');
      return 1;
    }
    await writeFile(resolve(parsed.values.out), JSON.stringify(snapshot, null, 2) + '\n');
    output.stdout(
      JSON.stringify({
        goals: snapshot.goals.length,
        actions: rows.length,
        assignments: snapshot.assignments.length,
        semanticReview: 'not-run',
        output: resolve(parsed.values.out),
      }) + '\n',
    );
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}
