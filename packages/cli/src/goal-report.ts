import { relative } from 'node:path';
import type {
  Action,
  GoalSnapshot,
  GoalAnalysisResult,
  GoalBatchResult,
} from '@tracemetis/runtime';

export interface GoalRunProvenance {
  readonly engine?: 'cli' | 'anyagent';
  readonly runDirectory: string;
  readonly inputHash: string;
  readonly labeler: string;
  readonly reviewer: string;
  readonly independence: string;
}
const cell = (value: string) => value.replaceAll('|', '\\|').replaceAll('\n', '<br>');
export function goalReport(
  snapshot: GoalSnapshot,
  actions: readonly Action[],
  result: GoalAnalysisResult,
  provenance: GoalRunProvenance,
): string {
  const numbers = new Map(actions.map((a, i) => [a.id, i + 1]));
  const targets = new Map([
    ...snapshot.goals.map((g) => [g.id, g.title] as const),
    ...snapshot.constraints.map((c) => [c.id, c.description] as const),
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
    `状态：${result.accepted ? '核查通过（没有 error）' : '仍有未解决问题，未通过'}；语义核查：${result.semanticReview}。`,
    '',
    `标注模型：${provenance.labeler}；核查模型：${provenance.reviewer}。${provenance.independence}`,
    '',
    provenance.engine === 'anyagent'
      ? '每批从独立的标注会话开始，修订沿用本批会话。每次语义核查使用新会话。'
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
        `${'  '.repeat(depth)}- **${g.title}**（${g.kind} / ${g.status}）— 直接动作：${assigned(g.id) || '由子目标推进'}`,
      );
      if (g.outcome) lines.push(`${'  '.repeat(depth + 1)}结果：${g.outcome.text}`);
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  lines.push('', '## 约束', '');
  for (const c of snapshot.constraints)
    lines.push(`- ${c.description}（${c.status}）；动作：${assigned(c.id) || '无专门动作'}`);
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
    '## 核查与修订记录',
    '',
    '| 轮次 | 规则问题 | 语义问题 | 语义核查 |',
    '| --- | --- | --- | --- |',
  );
  for (const r of result.rounds)
    lines.push(
      `| ${r.round + 1} | ${r.ruleIssues.length} | ${r.semanticIssues.length} | ${r.semanticReview} |`,
    );
  for (let i = 1; i < result.rounds.length; i++) {
    const before = result.rounds[i - 1]!.snapshot;
    const after = result.rounds[i]!.snapshot;
    const oldAssignments = new Map(before.assignments.map((a) => [a.actionId, a.target]));
    const changed = after.assignments.filter(
      (a) => JSON.stringify(a.target) !== JSON.stringify(oldAssignments.get(a.actionId)),
    );
    lines.push(
      '',
      `第 ${i + 1} 轮修订：${changed.length} 个动作改变归属；目标数 ${before.goals.length} → ${after.goals.length}。`,
      '',
    );
    for (const a of changed) {
      const previous = oldAssignments.get(a.actionId);
      const previousTitle = previous
        ? (before.goals.find((g) => g.id === previous.id)?.title ??
          before.constraints.find((c) => c.id === previous.id)?.description ??
          previous.id)
        : '无法归属 / 不适用';
      const nextTitle = a.target ? (targets.get(a.target.id) ?? a.target.id) : '无法归属 / 不适用';
      lines.push(
        `- 动作 ${numbers.get(a.actionId)}：${previousTitle} → ${nextTitle}。${a.rationale.text}`,
      );
    }
  }
  lines.push(
    '',
    '各轮 snapshot、问题清单、模型原始输出和用量保存在运行目录中。模型修改不保证逐条接受核查意见；最终仍报告的问题如下。',
    '',
  );
  const final = result.rounds.at(-1)!;
  for (const issue of final.issues)
    lines.push(`- [${issue.severity}] ${issue.code}：${issue.message}`);
  if (!final.issues.length) lines.push('无未解决的核查问题。');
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
      ? '模型身份和 token 用量取自 SDK 调用记录。Codex 报告线程所选模型，网关后的模型身份无法独立确认。每次调用的会话标识与用量见运行目录。'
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
    '上面的核查轮次属于最后一批。下表记录每批交接时的状态。',
    '',
    '| 批 | 动作 | 目标 | 待定 | 旧动作换归属 | 核查轮数 | 交接时的错误 / 警告 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const relativeRun = relative(outDirectory, runDirectory);
  for (const [i, b] of batches.entries()) {
    const dir =
      relativeRun + '/' + (ranges[i]!.directory ?? 'batch-' + String(i + 1).padStart(2, '0'));
    const reassign = b.diff.assignments.filter((a) => a.revised && a.before !== a.after);
    const issues = b.rounds.at(-1)!.issues;
    lines.push(
      `| [${i + 1}](${dir}/snapshot.json) | ${ranges[i]!.from > ranges[i]!.to ? (ranges[i]!.last ? '收尾' : '证据更新') : ranges[i]!.from + '–' + ranges[i]!.to} | ${b.snapshot.goals.length} | ${b.diff.pending.length} | [${reassign.length}](${dir}/diff.json) | ${b.rounds.length} | ${issues.filter((v) => v.severity === 'error').length} / ${issues.filter((v) => v.severity === 'warning').length} |`,
    );
  }
  for (const [i, b] of batches.entries()) {
    const dir =
      relativeRun + '/' + (ranges[i]!.directory ?? 'batch-' + String(i + 1).padStart(2, '0'));
    lines.push(
      '',
      '### 第 ' + (i + 1) + ' 批',
      '',
      `[快照](${dir}/snapshot.json) · [进展和待定项](${dir}/state.json) · [全部差异](${dir}/diff.json) · [改判依据](${dir}/changes.json) · [核查记录](${dir}/check.json)`,
      '',
    );
    for (const id of b.diff.added) {
      const full = b.snapshot.sessionId + '/' + id;
      const name =
        b.snapshot.goals.find((v) => v.id === full)?.title ??
        b.snapshot.constraints.find((v) => v.id === full)?.description;
      lines.push(`- 新增 ${id} · ${name}`);
    }
    for (const a of b.diff.assignments.filter((v) => v.revised && v.before !== v.after))
      lines.push(
        `- 动作 ${a.action.slice(1)} 从 ${a.before ?? '无归属'} 改归 ${a.after ?? '无归属'}。`,
      );
    for (const c of b.changes)
      lines.push(`- 动作 ${c.trigger.slice(1)} 触发 ${c.targets.join('、')} 的修订。${c.why}`);
  }
  return lines.join('\n') + '\n';
}
