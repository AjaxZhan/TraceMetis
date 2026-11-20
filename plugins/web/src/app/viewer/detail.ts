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
import type { ActionDetail } from '../../shared/protocol.js';
import { clock, h, modal, plural, stamp, type Child } from '../dom.js';
import { icon } from '../icons.js';
import { markdown } from './markdown.js';
import { ancestors, goalKey, STATUS_LABEL, subtreeActions, type TreeModel } from './model.js';

export interface DetailContext {
  readonly model: TreeModel;
  readonly key: string | undefined;
  readonly frames: readonly TimelineFrame[];
  readonly actions: readonly Action[];
  /** Reader-facing cards; they describe the final frame only. */
  readonly presentation?: Presentation | undefined;
  /** Targets of the presentation whose detail card is not written yet. */
  readonly pending?: ReadonlySet<string>;
  readonly pendingLabel?: string;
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
    h('span', null, c.text),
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

/** Writes the detail card of a block shown without one, when the analysis can. */
function writeButton(card: NodePresentation | undefined, ctx: DetailContext): HTMLElement | null {
  const request = ctx.requestDetail;
  if (!card || card.sections.length || !request) return null;
  const label = 'Write detail card';
  const button = h(
    'button',
    {
      class: 'button small primary',
      title:
        'Write the reader questions and facts of this block with the “Write details” agent; the other blocks keep what they have',
      onclick: () => {
        button.disabled = true;
        button.textContent = 'Asking…';
        request(card.target.id).catch(() => {
          button.disabled = false;
          button.textContent = label;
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
        h('p', null, ctx.actions[i - 1]?.description ?? ''),
      ),
    ),
  );
  return details;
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
            h('span', { class: 'a-text' }, action?.description ?? 'Unknown action'),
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
          `${goals.length} · ${count('achieved')} achieved · ${count('active')} in progress${
            count('failed') ? ` · ${count('failed')} failed` : ''
          }`,
        ),
        model.constraints.size > 0 && [
          h('dt', null, 'Constraints'),
          h('dd', null, String(model.constraints.size)),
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
    ctx.pending?.has(card.target.id) &&
    h('span', { class: 'chip pending' }, ctx.pendingLabel ?? '详情生成中');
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

const MAX_TEXT = 12_000;

export function eventView(event: TraceEvent): HTMLElement {
  const text = event.text ?? '';
  const long = text.length > MAX_TEXT;
  const body = h('pre', { class: 'ev-text' }, long ? text.slice(0, MAX_TEXT) + '…' : text);
  return h(
    'li',
    { class: `ev ${event.kind}` },
    h(
      'div',
      { class: 'ev-head' },
      h('span', { class: 'chip' }, event.kind),
      event.agentId !== 'main' && h('span', { class: 'chip' }, event.agentId),
      h('span', { class: 'muted' }, clock(event.timestamp)),
    ),
    text && body,
    long &&
      h(
        'button',
        {
          class: 'link',
          title: 'Show the full text instead of the shortened one',
          onclick: (e: Event) => {
            body.textContent = text;
            (e.currentTarget as HTMLElement).remove();
          },
        },
        `Show all ${text.length.toLocaleString()} characters`,
      ),
    event.payload !== undefined &&
      h(
        'details',
        null,
        h('summary', null, 'Payload'),
        h('pre', { class: 'ev-payload' }, JSON.stringify(event.payload, null, 2).slice(0, 40_000)),
      ),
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
      body.replaceChildren(
        h(
          'div',
          { class: 'ev-summary' },
          h('span', { class: `chip a-kind ${detail.action.kind}` }, detail.action.kind),
          detail.action.startedAt && h('span', { class: 'muted' }, stamp(detail.action.startedAt)),
          owner && h('span', { class: 'muted' }, `in ${owner}`),
        ),
        h('p', { class: 'ev-desc' }, detail.action.description),
        detail.events.length
          ? h('ol', { class: 'events' }, detail.events.map(eventView))
          : h('p', { class: 'muted' }, 'The events of this action are not included.'),
      );
    },
    (error: unknown) => {
      body.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    },
  );
}
