import {
  STAGE_NAMES,
  type AgentUsage,
  type AnalysisStage,
  type AnalysisSummary,
} from '../shared/protocol.js';
import { h } from './dom.js';

const CLIENTS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  pi: 'Pi',
  cursor: 'Cursor',
  codebuddy: 'CodeBuddy',
};

const SHORT: Readonly<Record<AnalysisStage, string>> = {
  label: 'Grouping',
  organize: 'Organizing',
  name: 'Naming',
  present: 'Details',
};

/** `Claude · claude-sonnet-4-5 (team, high effort)`; a reported model fills in a default. */
export function agentText(u: AgentUsage): string {
  const model = u.model ?? u.reportedModel ?? 'default model';
  const extra = [u.provider, u.effort && `${u.effort} effort`].filter(Boolean).join(', ');
  const reported = u.model && u.reportedModel ? ` → ${u.reportedModel}` : '';
  return `${CLIENTS[u.client] ?? u.client} · ${model}${reported}${extra ? ` (${extra})` : ''}`;
}

/** Stages that share an agent and model are listed together. */
export function agentStrip(s: AnalysisSummary): HTMLElement | null {
  const usage = s.agents ?? [];
  if (!usage.length) return null;
  const groups = new Map<string, AgentUsage[]>();
  for (const u of usage) {
    const key = agentText(u);
    groups.set(key, [...(groups.get(key) ?? []), u]);
  }
  const single = groups.size === 1;
  return h(
    'div',
    { class: 'agent-strip' },
    [...groups].map(([text, stages]) =>
      h(
        'span',
        {
          class: 'agent-use',
          title: stages.map((u) => `${STAGE_NAMES[u.stage]}: ${text}`).join('\n'),
        },
        h(
          'span',
          { class: 'agent-stages' },
          single ? 'All stages' : stages.map((u) => SHORT[u.stage]).join(', '),
        ),
        h('span', { class: 'agent-model' }, text),
      ),
    ),
  );
}

const ANALYZING: Readonly<Record<'label' | 'organize' | 'name', string>> = {
  label: 'Grouping actions',
  organize: 'Organizing goals for actions',
  name: 'Naming goals for actions',
};

/** "Writing node details 12 of 110…", or without counts before the first card. */
export function detailsText(s: AnalysisSummary): string {
  const d = s.details;
  if (!d?.total) return 'Writing node details…';
  const failed = d.failed ? `, ${d.failed} failed` : '';
  return `Writing node details ${d.done} of ${d.total}${failed}…`;
}

/** Every action known so far: those read, or the source log's count when that is larger. */
export const totalActions = (s: AnalysisSummary) =>
  Math.max(s.observedActions, s.analyzedActions, s.sourceActions ?? 0);

/** Actions a complete analysis can still continue with. */
export const newActions = (s: AnalysisSummary) => (s.state === 'complete' ? pendingActions(s) : 0);

/** Actions in the log that the analysis has not grouped into goals yet. */
export const pendingActions = (s: AnalysisSummary) =>
  Math.max(0, (s.sourceActions ?? 0) - s.analyzedActions);

/** `Grouping actions 23–56 of 120…` while a batch is in progress. */
export function analyzingText(s: AnalysisSummary): string | undefined {
  const a = s.analyzing;
  if (!a) return undefined;
  const total = Math.max(totalActions(s), a.to);
  return `${ANALYZING[a.stage ?? 'label']} ${a.from}–${a.to} of ${total}…`;
}
