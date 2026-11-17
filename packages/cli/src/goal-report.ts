import { relative } from 'node:path';
import type { Action, Display, GoalSnapshot, GoalBatchResult } from '@tracemetis/runtime';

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
): string {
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
    '# 目标树与动作归属报告',
    '',
    `本次运行：${snapshot.runId}`,
    '',
    `输入：${actions.length} 个动作；${snapshot.goals.length} 个目标；${snapshot.constraints.length} 条约束；${snapshot.assignments.length} 条归属。`,
    '',
    `状态：${result.accepted ? '程序检查通过' : '仍有未解决的结构问题'}；标注模型：${provenance.labeler}。`,
    '',
    provenance.engine === 'anyagent'
      ? '每批一次标注调用：模型输出一串操作改目标树，程序执行并检查，有问题时在同一会话里修正。调用失败时换新会话重试。框里的名字和结论在每批标完后另起会话写出并检查。'
      : '每批基于已提交的目标树和新增证据更新。模型仅接收当前调用的输入，不能使用文件和命令工具。',
    '',
    `输入 SHA-256：${provenance.inputHash}；完整运行记录：${provenance.runDirectory}`,
    '',
    '## 目标树',
    '',
  ];
  const walk = (parent: string | null, depth: number): void => {
    for (const g of snapshot.goals.filter((g) => g.parentId === parent)) {
      lines.push(
        `${'  '.repeat(depth)}- **${targets.get(g.id)}**（${g.title} / ${g.status}）— 直接动作：${assigned(g.id) || '由子目标推进'}`,
      );
      const conclusion = box(g.id)?.result;
      if (conclusion) lines.push(`${'  '.repeat(depth + 1)}结论：${conclusion}`);
      if (g.outcome) lines.push(`${'  '.repeat(depth + 1)}结果：${g.outcome.text}`);
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  lines.push('', '## 约束', '');
  for (const c of snapshot.constraints)
    lines.push(`- ${targets.get(c.id)}（${c.status}）；动作：${assigned(c.id) || '无专门动作'}`);
  lines.push('', '## 先后与依赖', '');
  for (const r of snapshot.relations)
    lines.push(
      `- ${targets.get(r.from)} ${r.kind === 'precedes' ? '→' : '依赖'} ${targets.get(r.to)}：${r.rationale.text}`,
    );
  lines.push('', '## 动作归属', '', '| 编号 | 动作 | 归属 | 理由 |', '| --- | --- | --- | --- |');
  for (const [i, a] of actions.entries()) {
    const assignment = snapshot.assignments.find((x) => x.actionId === a.id);
    lines.push(
      `| ${i + 1} | ${cell(a.description)} | ${cell(assignment?.target ? (targets.get(assignment.target.id) ?? assignment.target.id) : '无法归属 / 不适用')} | ${cell(assignment?.rationale.text ?? '缺失')} |`,
    );
  }
  lines.push(
    '',
    '## 最后一批的检查与修正',
    '',
    '| 轮次 | 操作数 | 操作错误 | 待修问题 | 提醒 |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const r of result.rounds)
    lines.push(
      `| ${r.round + 1} | ${r.ops.length} | ${r.opErrors.length} | ${r.issues.length} | ${r.warnings.length} |`,
    );
  lines.push('', '最终仍报告的问题：', '');
  for (const issue of result.issues) lines.push(`- ${issue}`);
  if (!result.issues.length) lines.push('无未解决的结构问题。');
  if (result.warnings.length) {
    lines.push('', '提醒（不要求修正）：', '');
    for (const w of result.warnings) lines.push(`- ${w}`);
  }
  lines.push('', '## 不确定判断', '');
  for (const u of snapshot.uncertainties)
    lines.push(
      `- ${u.subjects.map((s) => (s.kind === 'action' ? `动作 ${numbers.get(s.id)}` : (targets.get(s.id) ?? s.id))).join('、')}：${u.chosen}；另一种理解：${u.alternative}。理由：${u.rationale.text}`,
    );
  if (!snapshot.uncertainties.length) lines.push('模型未报告不确定判断。');
  lines.push(
    '',
    '## 证据与限制',
    '',
    provenance.engine === 'anyagent'
      ? '模型身份和 token 用量取自 SDK 调用记录。Codex 报告线程所选模型，网关后的模型身份无法独立确认。每次调用的会话标识与用量见运行目录。检查只覆盖结构，没有独立的语义核查。'
      : 'Claude 模型名来自 modelUsage；Codex JSONL 不返回模型名，记录命令显式请求的模型。token 用量按客户端返回值记录，网关后端身份未做额外认证。模型推断和 Agent 自述不等同于独立验证了产物；source/eventId 可回到原始日志核对。',
  );
  return lines.join('\n') + '\n';
}

export function incrementalReport(
  ranges: readonly { from: number; to: number; directory?: string; last?: boolean }[],
  batches: GoalBatchResult[],
  runDirectory: string,
  outDirectory: string,
) {
  const lines = [
    '',
    '## 分批交接记录',
    '',
    '下表记录每批交接时的状态。有遗留问题的批照样交给下一批。',
    '',
    '| 批 | 动作 | 目标 | 待定 | 旧动作换归属 | 轮数 | 遗留问题 / 提醒 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const relativeRun = relative(outDirectory, runDirectory);
  const dir = (i: number) =>
    relativeRun + '/' + (ranges[i]!.directory ?? 'batch-' + String(i + 1).padStart(2, '0'));
  for (const [i, b] of batches.entries())
    lines.push(
      `| [${i + 1}](${dir(i)}/batch.md) | ${ranges[i]!.from > ranges[i]!.to ? (ranges[i]!.last ? '收尾' : '证据更新') : ranges[i]!.from + '–' + ranges[i]!.to} | ${b.snapshot.goals.length} | ${b.diff.pending.length} | [${b.diff.relabeled.length}](${dir(i)}/diff.json) | ${b.rounds.length} | ${b.issues.length} / ${b.warnings.length} |`,
    );
  for (const [i, b] of batches.entries()) {
    lines.push(
      '',
      '### 第 ' + (i + 1) + ' 批',
      '',
      `[批次输入](${dir(i)}/batch.md) · [操作](${dir(i)}/ops.json) · [labels.json](${dir(i)}/labels.json) · [进展](${dir(i)}/state.json) · [改判依据](${dir(i)}/changes.json) · [框里的字](${dir(i)}/display.json) · [检查记录](${dir(i)}/check.json)`,
      '',
    );
    const names = new Map(b.state.labels.goals.map((g) => [g.id as string, String(g.name)]));
    for (const t of b.userTurns)
      lines.push(
        `- 动作 ${t.action}（用户输入）：${t.decision === 'new_root' ? '新的根目标 ' + (t.root ?? '') : '属于已有目标'}。${t.why}`,
      );
    for (const id of b.diff.added) lines.push(`- 新增 ${id} · ${names.get(id) ?? ''}`);
    for (const id of b.diff.removed) lines.push(`- 删除 ${id}`);
    for (const n of b.diff.relabeled) lines.push(`- 动作 ${n} 换了归属。`);
    for (const c of b.changes)
      lines.push(`- 改判：${String(c.change)}${c.why ? '。' + String(c.why) : ''}`);
  }
  return lines.join('\n') + '\n';
}
