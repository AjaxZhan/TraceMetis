import type {
  AnalysisControl,
  AnalysisState,
  AnalysisSummary,
  SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import { analyzingText, newActions, pendingActions, totalActions } from '../agents.js';
import { h, modal, relative, toast } from '../dom.js';
import { explainError, originalError } from '../errors.js';
import { iconic, type IconName } from '../icons.js';
import { num, t, tp, type MessageKey } from '../i18n.js';

const STATE_KEYS: Readonly<Record<AnalysisState, MessageKey>> = {
  queued: 'shell.state.queued',
  running: 'shell.state.running',
  watching: 'shell.state.watching',
  stopped: 'shell.state.stopped',
  complete: 'shell.state.complete',
  failed: 'shell.state.failed',
  cancelled: 'shell.state.cancelled',
};

/** The state of an analysis as a badge names it, in the interface language. */
export const STATE_LABEL: Readonly<Record<AnalysisState, string>> = Object.defineProperties(
  {},
  Object.fromEntries(
    Object.entries(STATE_KEYS).map(([state, key]) => [
      state,
      { get: () => t(key), enumerable: true },
    ]),
  ),
) as Record<AnalysisState, string>;

export const active = (s: AnalysisSummary) =>
  s.state === 'running' || s.state === 'queued' || s.state === 'watching';

/** Analyses of each library session, oldest first. */
export function runsBySession(list: readonly AnalysisSummary[]): Map<string, AnalysisSummary[]> {
  const runs = new Map<string, AnalysisSummary[]>();
  for (const s of list)
    if (s.session) (runs.get(s.session) ?? runs.set(s.session, []).get(s.session)!).push(s);
  for (const list of runs.values())
    list.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  return runs;
}

export const sessionRunsHref = (session: string) => `#/analyses/${encodeURIComponent(session)}`;

/** The project of a session: the working directory the agent ran in, and the host it is on. */
export const projectKey = (s: SessionEntry) =>
  s.remote ? `ssh://${s.remote.target}${s.directory ?? ''}` : (s.directory ?? '');

/** "Run 2 of 3" for a session analyzed more than once. */
export function runChip(s: AnalysisSummary, runs: Map<string, AnalysisSummary[]>) {
  const list = s.session ? runs.get(s.session) : undefined;
  if (!list || list.length < 2) return undefined;
  return h(
    'a',
    {
      class: 'chip run',
      href: sessionRunsHref(s.session!),
      title: t('shell.run.title'),
    },
    t('shell.run.chip', { n: list.indexOf(s) + 1, total: list.length }),
  );
}

const FAILURE_PHASES: Readonly<Record<string, MessageKey>> = {
  inputs: 'shell.phase.inputs',
  goals: 'shell.phase.goals',
  presentation: 'shell.phase.presentation',
};

/** A word or two on why a failed analysis stopped: a known cause, else the phase it stopped in. */
export function failureReason(s: AnalysisSummary): string | undefined {
  if (s.state !== 'failed') return undefined;
  const cause = s.error && explainError(s.error).cause;
  const phase = s.phase ? FAILURE_PHASES[s.phase] : undefined;
  return cause || (phase && t(phase));
}

/** An error as text and a hint, with the original message folded away below them. */
export function errorBlock(raw: string): HTMLElement {
  const { text, hint, verbatim } = explainError(raw);
  return h(
    'div',
    { class: 'row-error' },
    h('div', { class: 'error-text' }, text),
    hint && h('div', { class: 'error-hint' }, hint),
    !verbatim &&
      h(
        'details',
        { class: 'error-details' },
        h('summary', null, t('shell.error.details')),
        h('code', null, originalError(raw)),
      ),
  );
}

export function stateBadge(s: AnalysisSummary): HTMLElement {
  const reason = failureReason(s);
  const label = reason ? `${STATE_LABEL[s.state]} · ${reason}` : STATE_LABEL[s.state];
  return h(
    'span',
    {
      class: `badge state-${s.state}`,
      title: s.error ? explainError(s.error).text : STATE_LABEL[s.state],
    },
    active(s) && h('span', { class: 'pulse' }),
    s.mode === 'live' && s.state !== 'complete' ? t('shell.state.live', { state: label }) : label,
  );
}

export function describe(s: AnalysisSummary): string {
  const parts = [];
  const analyzing = analyzingText(s);
  if (analyzing) parts.push(analyzing.replace(/…$/, ''));
  if (s.batches) parts.push(tp('shell.count.batch', 'shell.count.batches', s.batches));
  const total = totalActions(s),
    fresh = newActions(s);
  const actions = (n: number) => tp('shell.count.action', 'shell.count.actions', n);
  if (fresh) parts.push(actions(s.analyzedActions), t('shell.describe.new', { n: num(fresh) }));
  else if (total > s.analyzedActions) {
    parts.push(
      tp('shell.describe.doneOne', 'shell.describe.done', total, { done: num(s.analyzedActions) }),
    );
    if (active(s) && s.observedActions < total)
      parts.push(t('shell.describe.read', { n: num(s.observedActions) }));
  } else parts.push(actions(s.analyzedActions));
  if (s.goals) parts.push(tp('shell.count.goal', 'shell.count.goals', s.goals));
  const d = s.details;
  if (s.phase === 'presentation' && s.state === 'running')
    parts.push(
      d?.total
        ? t('shell.describe.detailsCount', {
            done: num(d.done),
            total: num(d.total),
            failed: d.failed ? t('shell.details.failed', { n: num(d.failed) }) : '',
          })
        : t('shell.describe.details'),
    );
  return parts.join(' · ');
}

export interface ButtonOptions {
  readonly control: (action: AnalysisControl) => void;
  readonly log: () => void;
  readonly exportHref: string;
  /** More buttons, placed before Log so that Log stays last. */
  readonly extra?: readonly HTMLElement[];
  /** Offers Delete while nothing runs the analysis. */
  readonly remove?: () => void;
}

/**
 * Picks an ended analysis up where it stopped, with whatever its log gained meanwhile.
 * Undefined while it runs, or when it is complete and the log has nothing new.
 */
export function continueButton(s: AnalysisSummary, onclick: () => void): HTMLElement | undefined {
  const ended = s.state === 'stopped' || s.state === 'failed' || s.state === 'cancelled';
  const pending = s.state === 'complete' || ended ? pendingActions(s) : 0;
  if (!ended && !pending) return undefined;
  const watch = s.mode === 'live' && s.state !== 'complete';
  const title = [
    pending
      ? tp('shell.continue.foundOne', 'shell.continue.found', pending)
      : t('shell.continue.title'),
    s.state === 'failed' && s.error
      ? t('shell.continue.stoppedBecause', { reason: explainError(s.error).text })
      : undefined,
  ]
    .filter(Boolean)
    .join('\n');
  return h(
    'button',
    { class: 'button small primary iconic', title, onclick },
    iconic('debug-continue', t(watch ? 'shell.button.resumeWatching' : 'shell.button.continue')),
    pending > 0 && h('span', { class: 'new-count' }, `+${num(pending)}`),
  );
}

export function analysisButtons(s: AnalysisSummary, options: ButtonOptions): HTMLElement[] {
  const result: HTMLElement[] = [];
  const button = (name: IconName, label: string, title: string, onclick: () => void, kind = '') =>
    h('button', { class: `button small iconic ${kind}`, title, onclick }, iconic(name, label));
  const next = continueButton(s, () => options.control('resume'));
  if (s.managed && active(s))
    result.push(
      button(
        'debug-stop',
        t(s.mode === 'live' ? 'shell.button.stopWatching' : 'shell.button.stop'),
        t('shell.button.stopTitle'),
        () => options.control('cancel'),
        'danger',
      ),
    );
  // An ended run has no job here, but any process may resume or finish it.
  if (
    s.mode === 'live' &&
    s.state !== 'complete' &&
    s.state !== 'queued' &&
    (s.managed || s.state !== 'running')
  )
    result.push(
      button(
        'check',
        t('shell.button.finish'),
        t('shell.button.finishTitle'),
        () => options.control('finish'),
        'primary',
      ),
    );
  if (next) result.push(next);
  if (s.state === 'complete')
    result.push(
      h(
        'a',
        {
          class: 'button small iconic',
          href: options.exportHref,
          download: '',
          title: t('shell.button.exportTitle'),
        },
        iconic('export', t('shell.button.export')),
      ),
    );
  result.push(...(options.extra ?? []));
  if (options.remove && !active(s))
    result.push(
      button(
        'trash',
        t('shell.button.delete'),
        t('shell.button.deleteTitle'),
        options.remove,
        'quiet danger',
      ),
    );
  result.push(
    button('output', t('shell.button.log'), t('shell.button.logTitle'), options.log, 'quiet'),
  );
  return result;
}

/** Asks before deleting an analysis; `deleted` runs once it is gone. */
export function confirmDeleteAnalysis(s: AnalysisSummary, deleted: () => void) {
  const remove = h(
    'button',
    { class: 'button danger', title: t('shell.delete.nowTitle') },
    t('shell.button.delete'),
  );
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      h('p', null, s.stored ? t('shell.delete.stored') : t('shell.delete.outside')),
      !s.stored && h('p', { class: 'path' }, s.directory),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          { class: 'button quiet', title: t('shell.delete.keepIt'), onclick: () => dialog.close() },
          t('shell.cancel'),
        ),
        remove,
      ),
    ),
    { title: t('shell.delete.title', { name: s.title ?? s.id }) },
  );
  remove.addEventListener('click', () => {
    remove.disabled = true;
    void api.delete(`/api/analyses/${encodeURIComponent(s.id)}`).then(
      () => {
        dialog.close();
        toast(t(s.stored ? 'shell.delete.deleted' : 'shell.delete.removed'));
        deleted();
      },
      (error: unknown) => {
        remove.disabled = false;
        toast((error as Error).message, 'error');
      },
    );
  });
}

/** Asks before deleting several analyses; `deleted` gets the IDs that are gone, even after a failure. */
export function confirmDeleteAnalyses(
  list: readonly AnalysisSummary[],
  deleted: (ids: ReadonlySet<string>) => void,
  run?: (s: AnalysisSummary) => string | undefined,
) {
  const outside = list.filter((s) => !s.stored);
  const remove = h(
    'button',
    { class: 'button danger', title: t('shell.delete.manyNowTitle') },
    tp('shell.delete.manyOne', 'shell.delete.many', list.length),
  );
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      h('p', null, t('shell.delete.manyText')),
      h(
        'ul',
        { class: 'confirm-list delete-list' },
        list.map((s) => {
          const name = run?.(s);
          return h(
            'li',
            null,
            h('span', { class: 'title', title: s.title ?? s.id }, s.title ?? s.id),
            h(
              'span',
              { class: 'muted' },
              `${name ? name + ' · ' : ''}${t('shell.delete.started', { when: relative(s.createdAt) })}`,
            ),
          );
        }),
      ),
      outside.length > 0 &&
        h(
          'p',
          { class: 'muted' },
          tp('shell.delete.outsideOne', 'shell.delete.outsideMany', outside.length),
        ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: t('shell.delete.keepThem'),
            onclick: () => dialog.close(),
          },
          t('shell.cancel'),
        ),
        remove,
      ),
    ),
    { title: tp('shell.delete.manyTitleOne', 'shell.delete.manyTitle', list.length) },
  );
  remove.addEventListener('click', () => {
    remove.disabled = true;
    void (async () => {
      const gone = new Set<string>();
      let failure: string | undefined;
      for (const s of list) {
        try {
          await api.delete(`/api/analyses/${encodeURIComponent(s.id)}`);
          gone.add(s.id);
        } catch (error) {
          failure ??= `${s.title ?? s.id}: ${(error as Error).message}`;
        }
      }
      dialog.close();
      if (failure)
        toast(
          t('shell.delete.partly', { done: num(gone.size), total: num(list.length), failure }),
          'error',
        );
      else toast(tp('shell.delete.manyDoneOne', 'shell.delete.manyDone', gone.size));
      if (gone.size) deleted(gone);
    })();
  });
}

export function showLog(path: string, title: string) {
  const pre = h('pre', { class: 'log' }, t('shell.loading'));
  const load = () =>
    api.get<{ lines: string[] }>(`${path}/log`).then(
      ({ lines }) => {
        pre.textContent = lines.length ? lines.join('\n') : t('shell.log.empty');
        pre.scrollTop = pre.scrollHeight;
      },
      (error: unknown) => (pre.textContent = (error as Error).message),
    );
  modal(
    h(
      'div',
      null,
      pre,
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button small',
            title: t('shell.log.refreshTitle'),
            onclick: () => void load(),
          },
          t('shell.log.refresh'),
        ),
      ),
    ),
    { title: t('shell.log.title', { name: title }), wide: true },
  );
  void load();
}
