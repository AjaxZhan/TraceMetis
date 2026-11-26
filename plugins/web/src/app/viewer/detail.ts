import type {
  Action,
  Claim,
  DetailBlock,
  Evidence,
  Goal,
  NodePresentation,
  Presentation,
  TimelineFrame,
  TraceEvent,
} from '@tracemetis/core';
import type { ActionDetail, SubagentSummary } from '../../shared/protocol.js';
import { describeToolCall, formatToolResult, toolParts } from '../../shared/trace.js';
import { clock, h, modal, plural, replace, stamp, type Child } from '../dom.js';
import { icon } from '../icons.js';
import { inlineMarkdown, markdown } from './markdown.js';
import {
  ancestors,
  goalKey,
  STATUS_LABEL,
  subtreeActions,
  type GoalNode,
  type TreeModel,
} from './model.js';

export interface DetailContext {
  readonly model: TreeModel;
  readonly key: string | undefined;
  readonly frames: readonly TimelineFrame[];
  readonly actions: readonly Action[];
  /** Reader-facing cards; they describe the final frame only. */
  readonly presentation?: Presentation | undefined;
  /** Targets of the presentation whose detail card is asked for and not written yet. */
  readonly pending?: ReadonlySet<string>;
  /** Targets whose detail card is being written, or waits for its turn, now. */
  readonly writing?: ReadonlySet<string>;
  /** Asks for the card of a block without one; absent while nothing can write it. */
  readonly requestDetail?: ((target: string) => Promise<void>) | undefined;
  readonly select: (key: string) => void;
  readonly seek: (index: number) => void;
  readonly openAction: (index: number) => void;
  readonly focus: (key: string) => void;
  /** The block the tree is zoomed into, if any. */
  readonly focused?: string | undefined;
  /** The user messages of the shown block start open. */
  readonly usersOpen?: boolean;
  readonly toggleUsers?: (open: boolean) => void;
  /** Briefly highlights the Subagents section when opened from a subagent chip. */
  readonly subagentsFocus?: boolean;
  readonly openSubagentFlow?: ((subagent: SubagentSummary) => void) | undefined;
  readonly analyzeSubagent?: ((subagent: SubagentSummary) => Promise<void>) | undefined;
  readonly openSubagentTree?:
    ((subagent: SubagentSummary, parentGoalTitle?: string) => void) | undefined;
}

const basisLabel: Record<Claim['basis'], string> = {
  observed: 'observed',
  reported: 'reported by the agent',
  inferred: 'inferred',
};

function claim(c: Claim | undefined, ctx: DetailContext): Child {
  if (!c?.text) return null;
  return h(
    'div',
    { class: 'claim' },
    h('span', null, inlineMarkdown(c.text)),
    ' ',
    h('span', { class: `basis ${c.basis}`, title: `Basis: ${basisLabel[c.basis]}` }, c.basis),
    evidenceLinks(c.evidence, ctx),
  );
}

const eventAction = (ctx: DetailContext) => {
  const map = new Map<string, number>();
  ctx.actions.forEach((action, i) => action.eventIds.forEach((id) => map.set(id, i + 1)));
  return map;
};

function evidenceLinks(evidence: readonly Evidence[], ctx: DetailContext): Child {
  const byEvent = eventAction(ctx);
  const indexes = [
    ...new Set(
      evidence.flatMap((e) =>
        e.eventId && byEvent.has(e.eventId) ? [byEvent.get(e.eventId)!] : [],
      ),
    ),
  ].sort((a, b) => a - b);
  if (!indexes.length) return null;
  return h(
    'span',
    { class: 'evidence' },
    indexes
      .slice(0, 8)
      .map((i) =>
        h(
          'button',
          { class: 'action-ref', title: `Open action ${i}`, onclick: () => ctx.openAction(i) },
          `#${i}`,
        ),
      ),
    indexes.length > 8 && h('span', { class: 'muted' }, ` +${indexes.length - 8}`),
  );
}

function block(b: DetailBlock, ctx: DetailContext): Child {
  switch (b.kind) {
    case 'text':
      return h('div', { class: 'blk' }, claim(b.claim, ctx));
    case 'list':
      return h(
        b.ordered ? 'ol' : 'ul',
        { class: 'blk' },
        b.items.map((item) => h('li', null, claim(item, ctx))),
      );
    case 'fields':
      return h(
        'dl',
        { class: 'blk fields' },
        b.fields.map((f) => [h('dt', null, f.label), h('dd', null, claim(f.value, ctx))]),
      );
    case 'table':
      return h(
        'div',
        { class: 'blk table-wrap' },
        h(
          'table',
          null,
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              b.columns.map((c) => h('th', null, c)),
            ),
          ),
          h(
            'tbody',
            null,
            b.rows.map((row) =>
              h(
                'tr',
                null,
                row.map((cell) => h('td', null, cell)),
              ),
            ),
          ),
        ),
        evidenceLinks(b.evidence, ctx),
      );
    case 'quote':
      return h(
        'blockquote',
        { class: 'blk' },
        h('div', null, b.evidence.quote ?? ''),
        b.translation && h('div', { class: 'translation' }, b.translation),
        evidenceLinks([b.evidence], ctx),
      );
    case 'markdown':
      return h('div', { class: 'blk' }, markdown(b.text));
  }
}

function section(title: string | undefined, ...children: Child[]): HTMLElement {
  return h('section', { class: 'd-sec' }, title !== undefined && h('h3', null, title), ...children);
}

const writingLabel = () => [h('span', { class: 'spinner' }), 'Writing detail card…'];

/**
 * Writes the detail card of a block shown without one, when the analysis can. While the card
 * is written the button spins, until the card replaces it.
 */
function writeButton(card: NodePresentation | undefined, ctx: DetailContext): HTMLElement | null {
  if (!card || card.sections.length) return null;
  const id = card.target.id;
  if (ctx.writing?.has(id))
    return h(
      'button',
      {
        class: 'button small primary writing',
        disabled: true,
        title:
          'The “Write details” agent is writing the card of this block; it shows here once it is done',
      },
      writingLabel(),
    );
  const request = ctx.requestDetail;
  if (!request) return null;
  const label = 'Write detail card';
  const button = h(
    'button',
    {
      class: 'button small primary',
      title:
        'Write the reader questions and facts of this block only, with the “Write details” agent; the other blocks keep what they have',
      onclick: () => {
        button.disabled = true;
        button.classList.add('writing');
        replace(button, ...writingLabel());
        request(id).catch(() => {
          button.disabled = false;
          button.classList.remove('writing');
          replace(button, label);
        });
      },
    },
    label,
  );
  return button;
}

interface HistoryEntry {
  readonly index: number;
  readonly text: string;
  readonly kind: 'added' | 'changed' | 'removed';
}

/** How one block changed from frame to frame up to the shown one. */
function history(ctx: DetailContext, key: string): HistoryEntry[] {
  const id = key.slice(2);
  const isGoal = key.startsWith('g:');
  const entries: HistoryEntry[] = [];
  let before: { title: string; status: string; parent: string | null; result?: string } | undefined;
  for (let i = 0; i <= ctx.model.index && i < ctx.frames.length; i++) {
    const frame = ctx.frames[i]!;
    const goal = isGoal ? frame.snapshot.goals.find((g) => g.id === id) : undefined;
    const constraint = isGoal ? undefined : frame.snapshot.constraints.find((c) => c.id === id);
    const item = goal ?? constraint;
    const label = frame.labels[id];
    if (!item) {
      if (before) entries.push({ index: i, kind: 'removed', text: 'Removed' });
      before = undefined;
      continue;
    }
    const now = {
      title: label?.title || (goal ? goal.title : constraint!.description),
      status: item.status,
      parent: goal ? goal.parentId : constraint!.goalId,
      ...(label?.result ? { result: label.result } : {}),
    };
    const titleOf = (parent: string | null) => {
      if (!parent) return 'the top level';
      const g = frame.snapshot.goals.find((x) => x.id === parent);
      return `“${frame.labels[parent]?.title || g?.title || parent}”`;
    };
    if (!before) entries.push({ index: i, kind: 'added', text: `Appeared as “${now.title}”` });
    else {
      if (before.title !== now.title)
        entries.push({ index: i, kind: 'changed', text: `Renamed from “${before.title}”` });
      if (before.parent !== now.parent)
        entries.push({ index: i, kind: 'changed', text: `Moved under ${titleOf(now.parent)}` });
      if (before.status !== now.status)
        entries.push({
          index: i,
          kind: 'changed',
          text: `${STATUS_LABEL[before.status as Goal['status']] ?? before.status} → ${
            STATUS_LABEL[now.status as Goal['status']] ?? now.status
          }`,
        });
      if (now.result && before.result !== now.result)
        entries.push({ index: i, kind: 'changed', text: `Result: ${now.result}` });
    }
    before = now;
  }
  return entries;
}

function historySection(ctx: DetailContext, key: string): Child {
  const entries = history(ctx, key);
  if (ctx.frames.length < 2 || !entries.length) return null;
  return section(
    'History',
    h(
      'ol',
      { class: 'history' },
      entries.map((e) =>
        h(
          'li',
          { class: e.kind },
          h(
            'button',
            {
              class: 'frame-ref',
              title: 'Show this batch',
              onclick: () => ctx.seek(e.index),
              'aria-current': e.index === ctx.model.index ? 'true' : null,
            },
            `Batch ${e.index + 1}`,
          ),
          h('span', null, e.text),
        ),
      ),
    ),
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m}m ${s}s` : `${m}m`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tokens`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tokens`;
  return `${n} tokens`;
}

function cleanSnippet(text: string): string {
  return text
    .replace(/^#+\s+/gmu, '')
    .replace(/```[\s\S]*?```/gu, '')
    .replace(/[*_`>-]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 220);
}

function subagentActionBar(
  ctx: DetailContext,
  sa: SubagentSummary,
  parentGoalTitle: string | undefined,
): Child {
  const items: Child[] = [];
  if (sa.hasTrace && ctx.openSubagentFlow) {
    const openFlow = ctx.openSubagentFlow;
    items.push(
      h(
        'button',
        {
          type: 'button',
          class: 'button small',
          title: 'Inspect the step-by-step actions and tool calls of this subagent',
          onclick: () => openFlow(sa),
        },
        icon('wrench'),
        sa.stats?.actions ? `View flow (${sa.stats.actions})` : 'View flow',
      ),
    );
  }

  const a = sa.analysis;
  if (a && (a.state === 'complete' || a.batches > 0) && ctx.openSubagentTree) {
    const openTree = ctx.openSubagentTree;
    const running = ['queued', 'running', 'watching'].includes(a.state);
    items.push(
      h(
        'button',
        {
          type: 'button',
          class: 'button small primary',
          title: 'Drill into this subagent’s goal tree in the canvas',
          onclick: () => openTree(sa, parentGoalTitle),
        },
        icon('type-hierarchy'),
        running
          ? `Watch goal tree (${plural(a.goals, 'goal')}…) →`
          : `Open goal tree (${plural(a.goals, 'goal')}) →`,
      ),
    );
  } else if (a && ['queued', 'running', 'watching'].includes(a.state)) {
    const openTree = ctx.openSubagentTree;
    const statusText = a.analyzing
      ? `Analyzing #${a.analyzing.from}–${a.analyzing.to}…`
      : a.state === 'queued'
        ? 'Queued for goal tree…'
        : 'Building goal tree…';
    items.push(
      h(
        'button',
        {
          type: 'button',
          class: 'button small',
          disabled: !openTree,
          title: openTree ? 'Open and watch the subagent goal tree live' : statusText,
          onclick: openTree ? () => openTree(sa, parentGoalTitle) : undefined,
        },
        h('span', { class: 'spinner' }),
        statusText,
      ),
    );
  } else if (a && ['failed', 'stopped', 'cancelled'].includes(a.state) && ctx.analyzeSubagent) {
    const analyze = ctx.analyzeSubagent;
    const retryLabel = 'Retry goal tree';
    const button = h(
      'button',
      {
        type: 'button',
        class: 'button small',
        title: a.error ?? 'Resume or retry building this subagent’s goal tree',
        onclick: () => {
          button.disabled = true;
          button.textContent = 'Starting…';
          analyze(sa).catch(() => {
            button.disabled = false;
            button.textContent = retryLabel;
          });
        },
      },
      icon('debug-restart'),
      retryLabel,
    );
    items.push(button);
  } else if (!a && sa.hasTrace && ctx.analyzeSubagent) {
    const analyze = ctx.analyzeSubagent;
    const label = 'Analyze goal tree';
    const button = h(
      'button',
      {
        type: 'button',
        class: 'button small primary',
        title: 'Build the goal tree of this subagent’s trajectory on demand',
        onclick: () => {
          button.disabled = true;
          button.textContent = 'Starting…';
          analyze(sa).catch(() => {
            button.disabled = false;
            button.replaceChildren(icon('type-hierarchy'), label);
          });
        },
      },
      icon('type-hierarchy'),
      label,
    );
    items.push(button);
  } else if (!sa.hasTrace && !a) {
    items.push(
      h(
        'span',
        { class: 'sub-no-trace muted small' },
        'Parent-recorded summary · no separate subagent log on disk',
      ),
    );
  }

  if (!items.length) return null;
  return h('div', { class: 'sub-actions' }, ...items);
}

function subagentCard(
  ctx: DetailContext,
  sa: SubagentSummary,
  parentGoalTitle: string | undefined,
): HTMLElement {
  const stats: string[] = [];
  if (sa.agentType) stats.push(sa.agentType);
  if (sa.model) stats.push(sa.model);
  if (sa.stats?.actions) stats.push(plural(sa.stats.actions, 'action'));
  if (sa.stats?.toolUses) stats.push(plural(sa.stats.toolUses, 'tool call'));
  if (sa.stats?.durationMs) stats.push(formatDuration(sa.stats.durationMs));
  if (sa.stats?.totalTokens) stats.push(formatTokens(sa.stats.totalTokens));
  const snippet = sa.report ? cleanSnippet(sa.report) : '';
  const hasDistinctPrompt =
    !!sa.prompt && sa.prompt.replace(/\s+/gu, ' ').trim() !== sa.description.trim();

  return h(
    'article',
    { class: `subagent-card st-${sa.status}` },
    h(
      'div',
      { class: 'sub-head' },
      icon('robot'),
      h('span', { class: 'sub-title' }, sa.description),
      sa.status === 'failed' && h('span', { class: 'chip sa-fail' }, 'failed'),
      sa.status === 'running' && h('span', { class: 'chip pending' }, 'in progress'),
      h(
        'span',
        { class: 'sub-refs' },
        h(
          'button',
          {
            type: 'button',
            class: 'action-ref',
            title: `Show dispatch action #${sa.actionIndex}`,
            onclick: () => ctx.openAction(sa.actionIndex),
          },
          `#${sa.actionIndex}`,
        ),
        sa.reportActionIndex !== undefined &&
          sa.reportActionIndex !== sa.actionIndex && [
            h('span', { class: 'muted small' }, ' → '),
            h(
              'button',
              {
                type: 'button',
                class: 'action-ref',
                title: `Show report action #${sa.reportActionIndex}`,
                onclick: () => ctx.openAction(sa.reportActionIndex!),
              },
              `#${sa.reportActionIndex}`,
            ),
          ],
      ),
    ),
    stats.length > 0 && h('div', { class: 'sub-stats' }, stats.join(' · ')),
    snippet && h('p', { class: 'sub-preview' }, snippet),
    sa.analysis?.error &&
      sa.analysis.state === 'failed' &&
      h('p', { class: 'warn small sub-err' }, sa.analysis.error),
    (hasDistinctPrompt || sa.report) &&
      h(
        'div',
        { class: 'sub-folds' },
        sa.report &&
          h(
            'details',
            { class: 'sub-fold' },
            h('summary', null, 'Returned report'),
            h('div', { class: 'sub-fold-body' }, markdown(sa.report)),
          ),
        hasDistinctPrompt &&
          h(
            'details',
            { class: 'sub-fold' },
            h('summary', null, 'Delegated prompt'),
            h('div', { class: 'sub-fold-body' }, markdown(sa.prompt!)),
          ),
      ),
    subagentActionBar(ctx, sa, parentGoalTitle),
  );
}

function subagentsSection(
  ctx: DetailContext,
  subagents: readonly SubagentSummary[],
  parentGoalTitle?: string,
): Child {
  if (!subagents.length) return null;
  return h(
    'section',
    { class: `d-sec d-subagents${ctx.subagentsFocus ? ' pulse' : ''}` },
    h(
      'h3',
      { class: 'sub-sec-head' },
      icon('robot'),
      subagents.length > 1 ? `Subagents (${subagents.length})` : 'Subagent',
    ),
    h(
      'div',
      { class: 'subagent-list' },
      subagents.map((sa) => subagentCard(ctx, sa, parentGoalTitle)),
    ),
  );
}

function descendantSubagentsNote(ctx: DetailContext, node: GoalNode): Child {
  if (node.subagents.length > 0 || node.totalSubagents === 0) return null;
  const holders: GoalNode[] = [];
  const walk = (k: string) => {
    const child = ctx.model.goals.get(k);
    if (!child) return;
    if (child.subagents.length > 0) holders.push(child);
    child.children.forEach(walk);
  };
  node.children.forEach(walk);
  if (!holders.length) return null;
  return h(
    'section',
    { class: 'd-sec d-subagents-note' },
    h(
      'div',
      { class: 'sub-descendants' },
      icon('robot'),
      h('span', null, `${plural(node.totalSubagents, 'subagent')} delegated in sub-goals: `),
      holders.slice(0, 5).map((holder, idx) => [
        idx > 0 && h('span', { class: 'muted' }, ' · '),
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: 'Select this sub-goal to inspect its subagents',
            onclick: () => ctx.select(holder.key),
          },
          `${holder.title} (${holder.subagents.length})`,
        ),
      ]),
    ),
  );
}

/** What the user said midway that led to this block, in their own words. */
function userMessages(ctx: DetailContext, indexes: readonly number[]): Child {
  if (!indexes.length) return null;
  const details: HTMLDetailsElement = h(
    'details',
    {
      class: 'd-sec d-users',
      open: !!ctx.usersOpen,
      ontoggle: () => ctx.toggleUsers?.(details.open),
    },
    h(
      'summary',
      { title: 'Show or hide what the user said' },
      h('h3', null, indexes.length > 1 ? `User messages (${indexes.length})` : 'User message'),
    ),
    indexes.map((i) =>
      h(
        'blockquote',
        { class: 'user-msg' },
        h(
          'button',
          {
            class: 'link',
            title: `Show action #${i} with its events`,
            onclick: () => ctx.openAction(i),
          },
          `#${i}`,
        ),
        markdown(ctx.actions[i - 1]?.description ?? ''),
      ),
    ),
  );
  return details;
}

function toolSummaryNodes(description: string): Child[] {
  const tool = toolParts(description);
  return [
    tool.name &&
      h(
        'span',
        { class: 'sa-tool' },
        tool.name,
        tool.calls > 1 &&
          h('span', { class: 'sa-calls', title: `${tool.calls} calls` }, `×${tool.calls}`),
      ),
    tool.input && h('span', { class: 'sa-input' }, tool.input),
    tool.failed > 0 && h('span', { class: 'chip sa-fail' }, `${tool.failed} failed`),
  ];
}

function actionList(ctx: DetailContext, indexes: readonly number[], title: string): Child {
  if (!indexes.length) return null;
  const shown = indexes.slice(0, 60);
  return section(
    title,
    h(
      'ol',
      { class: 'action-list' },
      shown.map((i) => {
        const action = ctx.actions[i - 1];
        const description = action?.description ?? 'Unknown action';
        return h(
          'li',
          null,
          h(
            'button',
            {
              class: 'action-row',
              title: `Show action #${i} with its events`,
              onclick: () => ctx.openAction(i),
            },
            h('span', { class: `a-kind ${action?.kind ?? ''}` }, `#${i}`),
            h(
              'span',
              { class: 'a-text' },
              action?.kind === 'tool' ? toolSummaryNodes(description) : inlineMarkdown(description),
            ),
          ),
        );
      }),
    ),
    indexes.length > shown.length &&
      h('p', { class: 'muted' }, `${indexes.length - shown.length} more not listed.`),
  );
}

function overview(ctx: DetailContext): HTMLElement {
  const { model } = ctx;
  const frame = model.frame;
  const goals = [...model.goals.values()];
  const count = (status: string) => goals.filter((g) => g.goal.status === status).length;
  const unknown = [...model.owner.values()].filter((v) => v === null).length;
  return h(
    'div',
    { class: 'detail-body' },
    h(
      'p',
      { class: 'hint' },
      'Select a block to see its details. Double-click it, or use its focus button, to show only what is inside it.',
    ),
    section(
      'This batch',
      h(
        'dl',
        { class: 'fields' },
        h('dt', null, 'Batch'),
        h('dd', null, `${model.index + 1} of ${ctx.frames.length}`),
        h('dt', null, 'Actions'),
        h(
          'dd',
          null,
          frame.actions.to >= frame.actions.from
            ? `${frame.actions.from}–${frame.actions.to} (of ${model.actions} analyzed)`
            : `none new (${model.actions} analyzed)`,
        ),
        frame.committedAt && [h('dt', null, 'Committed'), h('dd', null, stamp(frame.committedAt))],
        h('dt', null, 'Goals'),
        h(
          'dd',
          null,
          [
            String(goals.length),
            count('achieved') > 0 && `${count('achieved')} achieved`,
            count('partially-achieved') > 0 && `${count('partially-achieved')} partial`,
            count('active') > 0 && `${count('active')} in progress`,
            count('failed') > 0 && `${count('failed')} failed`,
            count('abandoned') > 0 && `${count('abandoned')} abandoned`,
          ]
            .filter(Boolean)
            .join(' · '),
        ),
        model.constraints.size > 0 && [
          h('dt', null, 'Constraints'),
          h('dd', null, String(model.constraints.size)),
        ],
        model.subagents.length > 0 && [
          h('dt', null, 'Subagents'),
          h('dd', null, plural(model.subagents.length, 'delegated subagent')),
        ],
        unknown > 0 && [h('dt', null, 'Unattributed'), h('dd', null, plural(unknown, 'action'))],
      ),
      !frame.accepted &&
        h(
          'p',
          { class: 'warn' },
          'Some checks still failed after the repair rounds for this batch.',
        ),
    ),
  );
}

export function renderDetail(container: HTMLElement, ctx: DetailContext) {
  const { model, key } = ctx;
  if (!key) {
    container.replaceChildren(overview(ctx));
    return;
  }
  const goal = model.goals.get(key);
  const constraint = model.constraints.get(key);
  if (!goal && !constraint) {
    container.replaceChildren(
      h(
        'div',
        { class: 'detail-body' },
        h('p', { class: 'hint' }, 'This block is not part of the batch shown.'),
        historySection(ctx, key),
      ),
    );
    return;
  }
  const card: NodePresentation | undefined =
    ctx.presentation && ctx.presentation.snapshotRevision === model.frame.revision
      ? ctx.presentation.nodes.find((n) => n.target.id === key.slice(2))
      : undefined;
  const pending =
    card &&
    !card.sections.length &&
    !ctx.writing?.has(card.target.id) &&
    ctx.pending?.has(card.target.id) &&
    h('span', { class: 'chip pending' }, 'Details pending');
  /** Until its card is written, a block shows the facts the tree records for it. */
  const written = !!card?.sections.length;
  const write = writeButton(card, ctx);

  if (constraint) {
    const c = constraint.constraint;
    const scope = c.goalId ? model.goals.get(goalKey(c.goalId)) : undefined;
    container.replaceChildren(
      h(
        'div',
        { class: 'detail-body' },
        h(
          'header',
          { class: 'd-head' },
          c.status !== 'unknown' &&
            h('span', { class: `chip st st-${c.status}` }, STATUS_LABEL[c.status]),
          h('span', { class: 'chip' }, 'constraint'),
          pending,
          h('h2', null, card?.title ?? constraint.title),
        ),
        h('p', null, c.description),
        constraint.result && h('p', { class: 'result-line' }, constraint.result),
        claim(c.outcome, ctx),
        write && h('div', { class: 'd-actions' }, write),
        subagentsSection(ctx, constraint.subagents, card?.title ?? constraint.title),
        section(
          'Scope',
          scope
            ? h(
                'button',
                {
                  class: 'link',
                  title: 'Select this block in the tree',
                  onclick: () => ctx.select(scope.key),
                },
                scope.title,
              )
            : h('span', null, 'The whole run'),
        ),
        card?.sections.map((s) =>
          section(
            s.heading,
            s.note && h('p', { class: 'muted' }, s.note),
            s.blocks.map((b) => block(b, ctx)),
          ),
        ),
        historySection(ctx, key),
        actionList(ctx, constraint.direct, `Actions (${constraint.direct.length})`),
      ),
    );
    return;
  }

  const node = goal!;
  const g = node.goal;
  const path = ancestors(model, key);
  const all = subtreeActions(model, key);
  const scoped = node.constraints.map((k) => model.constraints.get(k)!);
  container.replaceChildren(
    h(
      'div',
      { class: 'detail-body' },
      path.length > 0 &&
        h(
          'nav',
          { class: 'd-path', 'aria-label': 'Ancestors' },
          path.map((k) =>
            h(
              'button',
              { class: 'link', title: 'Select this parent block', onclick: () => ctx.select(k) },
              model.goals.get(k)!.title,
            ),
          ),
        ),
      h(
        'header',
        { class: 'd-head' },
        h('span', { class: `chip st st-${g.status}` }, STATUS_LABEL[g.status]),
        g.kind !== 'goal' && h('span', { class: 'chip' }, g.kind),
        g.track === 'side' && h('span', { class: 'chip' }, 'side work'),
        pending,
        h('h2', null, card?.title ?? node.title),
      ),
      node.result && h('p', { class: 'result-line' }, node.result),
      card?.summary ? claim(card.summary, ctx) : claim(g.outcome, ctx),
      ((node.children.length > 0 && ctx.focused !== key) || write) &&
        h(
          'div',
          { class: 'd-actions' },
          node.children.length > 0 &&
            ctx.focused !== key &&
            h(
              'button',
              {
                class: 'button small',
                title: 'Show only this block and what is inside it (double-click or F)',
                onclick: () => ctx.focus(key),
              },
              icon('move-diagonal'),
              'Focus on this block',
            ),
          write,
        ),
      userMessages(ctx, node.users),
      subagentsSection(ctx, node.subagents, card?.title ?? node.title),
      descendantSubagentsNote(ctx, node),
      card?.sections.map((s) =>
        section(
          s.heading,
          s.note && h('p', { class: 'muted' }, s.note),
          s.blocks.map((b) => block(b, ctx)),
        ),
      ),
      !written &&
        g.versions.length > 0 &&
        section(
          'Versions',
          h(
            'ol',
            { class: 'versions' },
            g.versions.map((v) =>
              h(
                'li',
                null,
                h('div', null, v.description),
                v.requirements.length > 0 &&
                  h(
                    'ul',
                    null,
                    v.requirements.map((r) => h('li', null, claim(r, ctx))),
                  ),
              ),
            ),
          ),
        ),
      card &&
        card.versions.length > 1 &&
        section(
          'Versions',
          h(
            'ol',
            { class: 'versions' },
            card.versions.map((v) =>
              h('li', null, h('b', null, v.title), ' — ', claim(v.line, ctx)),
            ),
          ),
        ),
      !written &&
        g.requirements.length > 0 &&
        section(
          'Requirements',
          h(
            'ul',
            null,
            g.requirements.map((r) => h('li', null, claim(r, ctx))),
          ),
        ),
      !written &&
        (g.parameters?.length ?? 0) > 0 &&
        section(
          'Limits',
          h(
            'ul',
            null,
            g.parameters!.map((r) => h('li', null, claim(r, ctx))),
          ),
        ),
      g.incidents.length > 0 &&
        section(
          'Incidents',
          h(
            'ul',
            { class: 'incidents' },
            g.incidents.map((incident) => {
              const at = ctx.actions.findIndex((a) => a.id === incident.actionId) + 1;
              return h(
                'li',
                null,
                claim(incident.description, ctx),
                at > 0 &&
                  h(
                    'button',
                    {
                      class: 'action-ref',
                      title: `Show action #${at}, where this happened`,
                      onclick: () => ctx.openAction(at),
                    },
                    `#${at}`,
                  ),
              );
            }),
          ),
        ),
      !written &&
        g.skippedSteps.length > 0 &&
        section(
          'Skipped steps',
          h(
            'ul',
            null,
            g.skippedSteps.map((s) => h('li', null, claim(s, ctx))),
          ),
        ),
      scoped.length > 0 &&
        section(
          'Constraints',
          h(
            'ul',
            { class: 'plain' },
            scoped.map((c) =>
              h(
                'li',
                null,
                h(
                  'button',
                  {
                    class: `pill st-${c.constraint.status}`,
                    title: 'Show this constraint',
                    onclick: () => ctx.select(c.key),
                  },
                  c.title,
                ),
              ),
            ),
          ),
        ),
      historySection(ctx, key),
      actionList(ctx, node.direct, `Actions (${node.direct.length})`),
      all.length > node.direct.length &&
        h(
          'p',
          { class: 'muted' },
          `${plural(all.length - node.direct.length, 'more action')} in sub-goals.`,
        ),
    ),
  );
}

const MAX_TEXT = 16_000;

const shorten = (text: string, full: boolean) =>
  !full && text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n…' : text;

function modeButton(label: string, title: string, onToggle: (raw: boolean) => void) {
  let active = false;
  const btn = h(
    'button',
    {
      type: 'button',
      class: 'ev-mode',
      'aria-pressed': 'false',
      title,
      onclick: () => {
        active = !active;
        btn.classList.toggle('on', active);
        btn.setAttribute('aria-pressed', String(active));
        onToggle(active);
      },
    },
    label,
  );
  return btn;
}

function payloadView(payload: TraceEvent['payload'], label = 'Payload'): Child {
  if (payload === undefined) return null;
  return h(
    'details',
    { class: 'ev-details' },
    h('summary', null, label),
    h('pre', { class: 'ev-payload' }, JSON.stringify(payload, null, 2).slice(0, 40_000)),
  );
}

export function eventView(event: TraceEvent, pairedSubagent = false): HTMLElement {
  const agent = event.agentId !== 'main' && h('span', { class: 'chip' }, event.agentId);
  const time = h('span', { class: 'muted' }, clock(event.timestamp));

  if (
    event.kind === 'user-message' ||
    event.kind === 'assistant-message' ||
    event.kind === 'reasoning'
  ) {
    const text = event.text ?? '';
    let full = false;
    let raw = false;
    const holder = h('div', { class: 'ev-content' });
    const renderBody = () => {
      const shown = shorten(text, full);
      holder.replaceChildren(raw ? h('pre', { class: 'ev-text' }, shown) : markdown(shown));
    };
    if (text) renderBody();
    const toggle =
      text &&
      modeButton('Raw', 'Switch between rendered Markdown and raw source', (on) => {
        raw = on;
        renderBody();
      });
    return h(
      'li',
      { class: `ev ${event.kind}` },
      h(
        'div',
        { class: 'ev-head' },
        h('span', { class: 'chip' }, event.kind),
        agent,
        time,
        toggle && h('span', { class: 'grow' }),
        toggle,
      ),
      text && holder,
      text.length > MAX_TEXT &&
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: 'Show the full message instead of the shortened one',
            onclick: (e: Event) => {
              full = true;
              renderBody();
              (e.currentTarget as HTMLElement).remove();
            },
          },
          `Show all ${text.length.toLocaleString()} characters`,
        ),
      payloadView(event.payload),
    );
  }

  if (event.kind === 'tool-call') {
    const info = describeToolCall(event);
    const prose = info.markdown;
    const primary = prose ?? info.code ?? event.text ?? '';
    let full = false;
    let raw = false;
    const holder = h('div', { class: 'ev-content' });
    const renderBody = () => {
      const shown = shorten(primary, full);
      holder.replaceChildren(
        prose && !raw
          ? markdown(shown)
          : h('pre', { class: info.code ? 'ev-code' : 'ev-text' }, shown),
      );
    };
    if (primary) renderBody();
    const toggle =
      prose &&
      modeButton('Raw', 'Switch between rendered Markdown and raw source', (on) => {
        raw = on;
        renderBody();
      });
    return h(
      'li',
      { class: 'ev tool-call' },
      h(
        'div',
        { class: 'ev-head' },
        h('span', { class: 'chip' }, 'tool-call'),
        info.name && h('span', { class: 'chip ev-tool' }, info.name),
        info.badge && h('span', { class: 'chip' }, info.badge),
        agent,
        time,
        toggle && h('span', { class: 'grow' }),
        toggle,
      ),
      info.label && h('p', { class: 'ev-call-label' }, info.label),
      primary && holder,
      primary.length > MAX_TEXT &&
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: 'Show the full input instead of the shortened one',
            onclick: (e: Event) => {
              full = true;
              renderBody();
              (e.currentTarget as HTMLElement).remove();
            },
          },
          `Show all ${primary.length.toLocaleString()} characters`,
        ),
      payloadView(event.payload, 'Input payload'),
    );
  }

  if (event.kind === 'tool-result') {
    const res = formatToolResult(event, pairedSubagent);
    let full = false;
    let mode: 'md' | 'text' | 'raw' = res.renderMarkdown ? 'md' : 'text';
    const holder = h('div', { class: 'ev-content' });
    const renderBody = () => {
      const source = mode === 'raw' ? res.rawText : res.text;
      const shown = shorten(source, full);
      holder.replaceChildren(
        mode === 'md' ? markdown(shown) : h('pre', { class: 'ev-text' }, shown),
      );
    };
    if (res.rawText) renderBody();

    let toggle: HTMLElement | false = false;
    if (res.canToggleMarkdown) {
      if (res.renderMarkdown) {
        toggle = modeButton('Raw', 'Switch between rendered Markdown and raw output', (on) => {
          mode = on ? 'raw' : 'md';
          renderBody();
        });
      } else {
        toggle = modeButton('Markdown', 'Render this tool output as Markdown', (on) => {
          mode = on ? 'md' : 'text';
          renderBody();
        });
      }
    } else if (res.unwrapped) {
      toggle = modeButton('Raw', 'Show the raw JSON wrapper instead of extracted stdout', (on) => {
        mode = on ? 'raw' : 'text';
        renderBody();
      });
    }

    const totalLen = Math.max(res.text.length, res.rawText.length);
    return h(
      'li',
      { class: `ev tool-result${res.isError ? ' is-error' : ''}` },
      h(
        'div',
        { class: 'ev-head' },
        h('span', { class: 'chip' }, 'tool-result'),
        res.isError && h('span', { class: 'chip ev-err' }, 'error'),
        agent,
        time,
        res.header && h('span', { class: 'muted small' }, `· ${res.header}`),
        toggle && h('span', { class: 'grow' }),
        toggle,
      ),
      res.rawText && holder,
      totalLen > MAX_TEXT &&
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            title: 'Show the full output instead of the shortened one',
            onclick: (e: Event) => {
              full = true;
              renderBody();
              (e.currentTarget as HTMLElement).remove();
            },
          },
          `Show all ${totalLen.toLocaleString()} characters`,
        ),
      payloadView(event.payload),
    );
  }

  const text = event.text ?? '';
  const long = text.length > MAX_TEXT;
  const body = h('pre', { class: 'ev-text' }, shorten(text, false));
  return h(
    'li',
    { class: `ev ${event.kind}` },
    h('div', { class: 'ev-head' }, h('span', { class: 'chip' }, event.kind), agent, time),
    text && body,
    long &&
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          title: 'Show the full text instead of the shortened one',
          onclick: (e: Event) => {
            body.textContent = text;
            (e.currentTarget as HTMLElement).remove();
          },
        },
        `Show all ${text.length.toLocaleString()} characters`,
      ),
    payloadView(event.payload),
  );
}

/** Renders an action's ordered trace events, pairing subagent calls with their results. */
export function eventListView(events: readonly TraceEvent[]): HTMLElement {
  let subagentPending = false;
  return h(
    'ol',
    { class: 'events' },
    events.map((ev) => {
      if (ev.kind === 'tool-call') {
        subagentPending = describeToolCall(ev).isSubagent;
        return eventView(ev, false);
      }
      if (ev.kind === 'tool-result') {
        const paired = subagentPending;
        subagentPending = false;
        return eventView(ev, paired);
      }
      return eventView(ev, false);
    }),
  );
}

export function showAction(
  load: () => Promise<ActionDetail>,
  index: number,
  owner: string | undefined,
) {
  const body = h('div', { class: 'action-detail' }, h('p', { class: 'muted' }, 'Loading…'));
  modal(body, { title: `Action #${index}`, wide: true });
  load().then(
    (detail) => {
      const { action, events } = detail;
      const isProse = action.kind === 'user' || action.kind === 'assistant';
      replace(
        body,
        h(
          'div',
          { class: 'ev-summary' },
          h('span', { class: `chip a-kind ${action.kind}` }, action.kind),
          action.startedAt && h('span', { class: 'muted' }, stamp(action.startedAt)),
          owner && h('span', { class: 'muted' }, `in ${owner}`),
        ),
        !isProse &&
          action.description &&
          h(
            'div',
            { class: 'ev-desc' },
            action.kind === 'tool'
              ? toolSummaryNodes(action.description)
              : inlineMarkdown(action.description),
          ),
        events.length
          ? eventListView(events)
          : [
              isProse &&
                action.description &&
                h('div', { class: 'ev-fallback-md' }, markdown(action.description)),
              h('p', { class: 'muted' }, 'The events of this action are not included.'),
            ],
      );
    },
    (error: unknown) => {
      body.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    },
  );
}
