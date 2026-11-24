import { relative } from 'node:path';
import {
  languageOf,
  type Action,
  type Display,
  type GoalSnapshot,
  type GoalBatchResult,
} from '@tracemetis/runtime';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

export interface GoalRunProvenance {
  readonly engine?: 'cli' | 'anyagent';
  readonly runDirectory: string;
  readonly inputHash: string;
  readonly labeler: string;
}
const cell = (value: string) => value.replaceAll('|', '\\|').replaceAll('\n', '<br>');
export function goalReport(
  snapshot: GoalSnapshot,
  actions: readonly Action[],
  result: GoalBatchResult,
  display: Display,
  provenance: GoalRunProvenance,
  language: MessageLanguage = 'zh',
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const colon = language === 'zh' ? '：' : ': ';
  const enumSep = language === 'zh' ? '、' : ', ';
  const numbers = new Map(actions.map((a, i) => [a.id, i + 1]));
  const local = (id: string) => id.slice(snapshot.sessionId.length + 1);
  const box = (id: string) => display.goals[local(id)] ?? display.constraints[local(id)];
  const targets = new Map([
    ...snapshot.goals.map((g) => [g.id, box(g.id)?.short || g.title] as const),
    ...snapshot.constraints.map((c) => [c.id, box(c.id)?.short || c.description] as const),
  ]);
  const assigned = (id: string) =>
    snapshot.assignments
      .filter((a) => a.target?.id === id)
      .map((a) => numbers.get(a.actionId))
      .join(', ');
  const lines = [
    msg('report.lines.12'),
    '',
    msg('report.lines.11', { runId: snapshot.runId }),
    '',
    msg('report.lines.10', {
      length: actions.length,
      length2: snapshot.goals.length,
      length3: snapshot.constraints.length,
      length4: snapshot.assignments.length,
    }),
    '',
    msg('report.lines.13', {
      p: result.accepted ? msg('report.lines.9') : msg('report.lines.8'),
      labeler: provenance.labeler,
    }),
    '',
    provenance.engine === 'anyagent' ? msg('report.lines.7') : msg('report.lines.6'),
    '',
    msg('report.lines.5', {
      inputHash: provenance.inputHash,
      runDirectory: provenance.runDirectory,
    }),
    '',
    msg('report.lines.4'),
    '',
  ];
  const walk = (parent: string | null, depth: number): void => {
    for (const g of snapshot.goals.filter((g) => g.parentId === parent)) {
      lines.push(
        msg('report.walk.4', {
          depth: '  '.repeat(depth),
          id: targets.get(g.id),
          title: g.title,
          status: g.status,
          p: assigned(g.id) || msg('report.walk.3'),
        }),
      );
      const conclusion = box(g.id)?.result;
      if (conclusion) lines.push(msg('report.walk.2', { p: '  '.repeat(depth + 1), conclusion }));
      if (g.outcome)
        lines.push(msg('report.walk.1', { p: '  '.repeat(depth + 1), text: g.outcome.text }));
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  lines.push('', msg('report.goalReport.19'), '');
  for (const c of snapshot.constraints)
    lines.push(
      msg('report.goalReport.21', {
        id: targets.get(c.id),
        status: c.status,
        p: assigned(c.id) || msg('report.goalReport.18'),
      }),
    );
  lines.push('', msg('report.goalReport.17'), '');
  for (const r of snapshot.relations)
    lines.push(
      `- ${targets.get(r.from)} ${r.kind === 'precedes' ? '→' : msg('report.goalReport.16')} ${targets.get(r.to)}${colon}${r.rationale.text}`,
    );
  lines.push(
    '',
    msg('report.goalReport.15'),
    '',
    msg('report.goalReport.14'),
    '| --- | --- | --- | --- |',
  );
  for (const [i, a] of actions.entries()) {
    const assignment = snapshot.assignments.find((x) => x.actionId === a.id);
    lines.push(
      `| ${i + 1} | ${cell(a.description)} | ${cell(assignment?.target ? (targets.get(assignment.target.id) ?? assignment.target.id) : msg('report.goalReport.13'))} | ${cell(assignment?.rationale.text ?? msg('report.goalReport.12'))} |`,
    );
  }
  lines.push(
    '',
    msg('report.goalReport.11'),
    '',
    msg('report.goalReport.10'),
    '| --- | --- | --- | --- | --- |',
  );
  for (const r of result.rounds)
    lines.push(
      `| ${r.round + 1} | ${r.ops.length} | ${r.opErrors.length} | ${r.issues.length} | ${r.warnings.length} |`,
    );
  lines.push('', msg('report.goalReport.9'), '');
  for (const issue of result.issues) lines.push(`- ${issue}`);
  if (!result.issues.length) lines.push(msg('report.goalReport.8'));
  if (result.warnings.length) {
    lines.push('', msg('report.goalReport.7'), '');
    for (const w of result.warnings) lines.push(`- ${w}`);
  }
  lines.push('', msg('report.goalReport.6'), '');
  for (const u of snapshot.uncertainties)
    lines.push(
      msg('report.goalReport.20', {
        p: u.subjects
          .map((s) =>
            s.kind === 'action'
              ? msg('report.goalReport.5', { id: numbers.get(s.id) })
              : (targets.get(s.id) ?? s.id),
          )
          .join(enumSep),
        chosen: u.chosen,
        alternative: u.alternative,
        text: u.rationale.text,
      }),
    );
  if (!snapshot.uncertainties.length) lines.push(msg('report.goalReport.4'));
  lines.push(
    '',
    msg('report.goalReport.3'),
    '',
    provenance.engine === 'anyagent' ? msg('report.goalReport.2') : msg('report.goalReport.1'),
  );
  return lines.join('\n') + '\n';
}

export function incrementalReport(
  ranges: readonly { from: number; to: number; directory?: string; last?: boolean }[],
  batches: GoalBatchResult[],
  runDirectory: string,
  outDirectory: string,
  language: MessageLanguage = 'zh',
) {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const lines = [
    '',
    msg('report.lines.3'),
    '',
    msg('report.lines.2'),
    '',
    msg('report.lines.1'),
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const relativeRun = relative(outDirectory, runDirectory);
  const dir = (i: number) =>
    relativeRun + '/' + (ranges[i]!.directory ?? 'batch-' + String(i + 1).padStart(2, '0'));
  for (const [i, b] of batches.entries())
    lines.push(
      `| [${i + 1}](${dir(i)}/batch.md) | ${ranges[i]!.from > ranges[i]!.to ? (ranges[i]!.last ? msg('report.incrementalReport.11') : msg('report.incrementalReport.10')) : ranges[i]!.from + '–' + ranges[i]!.to} | ${b.snapshot.goals.length} | ${b.diff.pending.length} | [${b.diff.relabeled.length}](${dir(i)}/diff.json) | ${b.rounds.length} | ${b.issues.length} / ${b.warnings.length} |`,
    );
  for (const [i, b] of batches.entries()) {
    lines.push(
      '',
      msg('report.incrementalReport.9') + (i + 1) + msg('report.incrementalReport.8'),
      '',
      msg('report.incrementalReport.7', { i: dir(i) }),
      '',
    );
    const names = new Map(b.state.labels.goals.map((g) => [g.id as string, String(g.name)]));
    for (const turn of b.userTurns)
      lines.push(
        msg('report.incrementalReport.12', {
          action: turn.action,
          p:
            turn.decision === 'new_root'
              ? msg('report.incrementalReport.6') + (turn.root ?? '')
              : msg('report.incrementalReport.5'),
          why: turn.why,
        }),
      );
    for (const id of b.diff.added)
      lines.push(msg('report.incrementalReport.4', { id, p: names.get(id) ?? '' }));
    for (const id of b.diff.removed) lines.push(msg('report.incrementalReport.3', { id }));
    for (const n of b.diff.relabeled) lines.push(msg('report.incrementalReport.2', { n }));
    for (const c of b.changes)
      lines.push(
        msg('report.incrementalReport.1', {
          change: String(c.change),
          p: c.why ? (language === 'zh' ? '。' : '. ') + String(c.why) : '',
        }),
      );
  }
  return lines.join('\n') + '\n';
}

export { languageOf };
