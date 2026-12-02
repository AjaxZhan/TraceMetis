import { type AgentUsage, type AnalysisStage, type AnalysisSummary } from '../shared/protocol.js';
import { h } from './dom.js';
import { icon } from './icons.js';
import { num, t, type MessageKey } from './i18n.js';

const CLIENTS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  pi: 'Pi',
  cursor: 'Cursor',
  codebuddy: 'CodeBuddy',
  antigravity: 'Antigravity',
};

export const clientName = (client: string) => CLIENTS[client] ?? client;

const STAGE_KEYS: Readonly<Record<AnalysisStage, [name: MessageKey, short: MessageKey]>> = {
  label: ['shell.stage.label', 'shell.stage.labelShort'],
  organize: ['shell.stage.organize', 'shell.stage.organizeShort'],
  name: ['shell.stage.name', 'shell.stage.nameShort'],
  present: ['shell.stage.present', 'shell.stage.presentShort'],
};

/** Every stage, in pipeline order. */
export const STAGES = Object.keys(STAGE_KEYS) as AnalysisStage[];

/** A stage's name, as "Group actions into goals". */
export const stageName = (stage: AnalysisStage) => t(STAGE_KEYS[stage][0]);

/** A stage's name in one word, as "Grouping". */
export const stageShort = (stage: AnalysisStage) => t(STAGE_KEYS[stage][1]);

/** `Claude · claude-sonnet-4-5 (team, high effort)`; a reported model fills in a default. */
export function agentText(u: AgentUsage): string {
  const model = u.model ?? u.reportedModel ?? t('shell.agents.defaultModel');
  const extra = [u.provider, u.effort && t('shell.agents.effort', { effort: u.effort })]
    .filter(Boolean)
    .join(t('shell.listSeparator'));
  const reported = u.model && u.reportedModel ? ` → ${u.reportedModel}` : '';
  return `${clientName(u.client)} · ${model}${reported}${extra ? ` (${extra})` : ''}`;
}

/** The stages of each distinct agent and model, in the order the stages run. */
function agentGroups(s: AnalysisSummary): Map<string, AgentUsage[]> {
  const groups = new Map<string, AgentUsage[]>();
  for (const u of s.agents ?? []) {
    const key = agentText(u);
    groups.set(key, [...(groups.get(key) ?? []), u]);
  }
  return groups;
}

/** The first agent and model, and how many others: `Claude · sonnet-4-5 +2`. */
export function agentSummary(s: AnalysisSummary): string | undefined {
  const groups = [...agentGroups(s).keys()];
  if (!groups.length) return undefined;
  return groups.length === 1 ? groups[0]! : `${groups[0]!} +${groups.length - 1}`;
}

/**
 * The agents and models of an analysis as one pill for a page header, which unfolds the
 * stages of each. Hidden while the analysis names none; `destroy` stops it listening.
 */
export function agentsPill() {
  const label = h('span', { class: 'agents-pill-label' });
  const panel = h('div', { class: 'agents-pill-panel' });
  const summary = h(
    'summary',
    { title: t('shell.agents.pillTitle') },
    icon('robot'),
    label,
    icon('chevron-down'),
  );
  const element = h('details', { class: 'agents-pill', hidden: true }, summary, panel);
  const outside = (event: Event) => {
    if (element.open && !element.contains(event.target as Node)) element.open = false;
  };
  document.addEventListener('pointerdown', outside);
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !element.open) return;
    event.stopPropagation();
    element.open = false;
    summary.focus();
  });
  return {
    element,
    show(s: AnalysisSummary) {
      const strip = agentStrip(s);
      label.textContent = agentSummary(s) ?? '';
      panel.replaceChildren(...(strip ? [strip] : []));
      element.hidden = !strip;
      if (!strip) element.open = false;
    },
    destroy: () => document.removeEventListener('pointerdown', outside),
  };
}

/** Stages that share an agent and model are listed together. */
export function agentStrip(s: AnalysisSummary): HTMLElement | null {
  const groups = agentGroups(s);
  if (!groups.size) return null;
  const single = groups.size === 1;
  return h(
    'div',
    { class: 'agent-strip' },
    [...groups].map(([text, stages]) =>
      h(
        'span',
        {
          class: 'agent-use',
          title: stages
            .map((u) => t('shell.agents.stageUse', { stage: stageName(u.stage), agent: text }))
            .join('\n'),
        },
        h(
          'span',
          { class: 'agent-stages' },
          single
            ? t('shell.agents.allStages')
            : stages.map((u) => stageShort(u.stage)).join(t('shell.listSeparator')),
        ),
        h('span', { class: 'agent-model' }, text),
      ),
    ),
  );
}

const ANALYZING: Readonly<Record<'label' | 'organize' | 'name', MessageKey>> = {
  label: 'shell.analyzing.label',
  organize: 'shell.analyzing.organize',
  name: 'shell.analyzing.name',
};

/** "Writing node details 12 of 110…", or without counts before the first card. */
export function detailsText(s: AnalysisSummary): string {
  const d = s.details;
  if (!d?.total) return t('shell.details.writing');
  const failed = d.failed ? t('shell.details.failed', { n: num(d.failed) }) : '';
  return t('shell.details.writingCount', { done: num(d.done), total: num(d.total), failed });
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
  return t(ANALYZING[a.stage ?? 'label'], { from: num(a.from), to: num(a.to), total: num(total) });
}
