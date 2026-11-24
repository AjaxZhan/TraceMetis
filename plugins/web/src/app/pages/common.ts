import type {
  AnalysisControl,
  AnalysisState,
  AnalysisSummary,
  SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import { analyzingText, detailsText, newActions, pendingActions, totalActions } from '../agents.js';
import { h, modal, plural, relative, toast } from '../dom.js';
import { explainError, originalError } from '../errors.js';
import { iconic, type IconName } from '../icons.js';

export const STATE_LABEL: Readonly<Record<AnalysisState, string>> = {
  queued: 'Queued',
  running: 'Analyzing',
  watching: 'Watching',
  stopped: 'Stopped',
  complete: 'Complete',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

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
      title: 'All analyses of this session',
    },
    `Run ${list.indexOf(s) + 1} of ${list.length}`,
  );
}

const FAILURE_PHASES: Readonly<Record<string, string>> = {
  inputs: 'setup',
  goals: 'goal analysis',
  presentation: 'presentation',
};

/** A word or two on why a failed analysis stopped: a known cause, else the phase it stopped in. */
export function failureReason(s: AnalysisSummary): string | undefined {
  if (s.state !== 'failed') return undefined;
  const cause = s.error && explainError(s.error).cause;
  return cause || (s.phase ? FAILURE_PHASES[s.phase] : undefined);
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
        h('summary', null, 'Details'),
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
    s.mode === 'live' && s.state !== 'complete' ? `Live · ${label}` : label,
  );
}

export function describe(s: AnalysisSummary): string {
  const parts = [];
  const analyzing = analyzingText(s);
  if (analyzing) parts.push(analyzing.replace(/…$/, ''));
  if (s.batches) parts.push(plural(s.batches, 'batch', 'batches'));
  const total = totalActions(s),
    fresh = newActions(s);
  if (fresh) parts.push(plural(s.analyzedActions, 'action'), `${fresh} new in the log`);
  else if (total > s.analyzedActions) {
    parts.push(`${s.analyzedActions} of ${plural(total, 'action')} done`);
    if (active(s) && s.observedActions < total) parts.push(`${s.observedActions} read`);
  } else parts.push(plural(s.analyzedActions, 'action'));
  if (s.goals) parts.push(plural(s.goals, 'goal'));
  if (s.phase === 'presentation' && s.state === 'running')
    parts.push(detailsText(s).replace(/…$/, '').replace('Writing node details', 'details'));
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
      ? `Found ${plural(pending, 'new action')} in the log. Continue adds ${pending === 1 ? 'it' : 'them'} to the existing goal tree instead of starting over; finished batches are kept.`
      : 'Continue from the last committed batch; finished batches are kept.',
    s.state === 'failed' && s.error
      ? `It stopped because: ${explainError(s.error).text}`
      : undefined,
  ]
    .filter(Boolean)
    .join('\n');
  return h(
    'button',
    { class: 'button small primary iconic', title, onclick },
    iconic('debug-continue', watch ? 'Resume watching' : 'Continue'),
    pending > 0 && h('span', { class: 'new-count' }, `+${pending.toLocaleString()}`),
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
        s.mode === 'live' ? 'Stop watching' : 'Stop',
        'Stop after saving the committed batches; you can resume later',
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
        'Finish',
        'The session has ended: analyze the remaining actions, write the details and export the page',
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
          title: 'Download a self-contained HTML page with timeline replay',
        },
        iconic('export', 'Export HTML'),
      ),
    );
  result.push(...(options.extra ?? []));
  if (options.remove && !active(s))
    result.push(
      button(
        'trash',
        'Delete',
        'Delete this analysis after a confirmation',
        options.remove,
        'quiet danger',
      ),
    );
  result.push(button('output', 'Log', 'Show the analysis log', options.log, 'quiet'));
  return result;
}

/** Asks before deleting an analysis; `deleted` runs once it is gone. */
export function confirmDeleteAnalysis(s: AnalysisSummary, deleted: () => void) {
  const remove = h(
    'button',
    { class: 'button danger', title: 'Delete the analysis now' },
    'Delete',
  );
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      h(
        'p',
        null,
        s.stored
          ? 'This removes the goal tree, the detail cards, the exported page and the log of this analysis. The session log it read is not touched.'
          : 'This takes the analysis off the list. Its files were written outside the work directory and stay where they are:',
      ),
      !s.stored && h('p', { class: 'path' }, s.directory),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          { class: 'button quiet', title: 'Keep it', onclick: () => dialog.close() },
          'Cancel',
        ),
        remove,
      ),
    ),
    { title: `Delete “${s.title ?? s.id}”?` },
  );
  remove.addEventListener('click', () => {
    remove.disabled = true;
    void api.delete(`/api/analyses/${encodeURIComponent(s.id)}`).then(
      () => {
        dialog.close();
        toast(s.stored ? 'Analysis deleted' : 'Analysis removed from the list');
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
    { class: 'button danger', title: 'Delete the selected analyses now' },
    `Delete ${plural(list.length, 'analysis', 'analyses')}`,
  );
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      h(
        'p',
        null,
        'This removes the goal trees, the detail cards, the exported pages and the logs of these analyses. The session logs they read are not touched.',
      ),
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
              `${name ? name + ' · ' : ''}started ${relative(s.createdAt)}`,
            ),
          );
        }),
      ),
      outside.length > 0 &&
        h(
          'p',
          { class: 'muted' },
          `${plural(outside.length, 'analysis was', 'analyses were')} written outside the work directory; ${outside.length === 1 ? 'it only leaves' : 'they only leave'} the list and ${outside.length === 1 ? 'its files stay' : 'their files stay'} where they are.`,
        ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          { class: 'button quiet', title: 'Keep them', onclick: () => dialog.close() },
          'Cancel',
        ),
        remove,
      ),
    ),
    { title: `Delete ${plural(list.length, 'analysis', 'analyses')}?` },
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
      if (failure) toast(`Deleted ${gone.size} of ${list.length}. ${failure}`, 'error');
      else toast(`${plural(gone.size, 'analysis', 'analyses')} deleted`);
      if (gone.size) deleted(gone);
    })();
  });
}

export function showLog(path: string, title: string) {
  const pre = h('pre', { class: 'log' }, 'Loading…');
  const load = () =>
    api.get<{ lines: string[] }>(`${path}/log`).then(
      ({ lines }) => {
        pre.textContent = lines.length ? lines.join('\n') : 'No log output yet.';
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
            title: 'Load the latest log lines',
            onclick: () => void load(),
          },
          'Refresh',
        ),
      ),
    ),
    { title: `Log · ${title}`, wide: true },
  );
  void load();
}
