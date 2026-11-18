import type { AnalysisControl, AnalysisState, AnalysisSummary } from '../../shared/protocol.js';
import { api } from '../api.js';
import { analyzingText, detailsText, newActions, pendingActions, totalActions } from '../agents.js';
import { h, modal, plural } from '../dom.js';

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

const FAILURE_CAUSES: readonly (readonly [RegExp, string])[] = [
  [/budget/i, 'budget used up'],
  [/timed out|timeout/i, 'timed out'],
  [/rate.?limit|\b429\b/i, 'rate limited'],
  [/api.?key|unauthori[sz]ed|authenticat|not logged in|\b40[13]\b/i, 'auth error'],
  [/do not match manifest|input was changed/i, 'inputs changed'],
  [/identities changed|action boundary|match its predecessor|incomplete trailing/i, 'log changed'],
  [/no extractable actions/i, 'no actions'],
];

const FAILURE_PHASES: Readonly<Record<string, string>> = {
  inputs: 'setup',
  goals: 'goal analysis',
  presentation: 'presentation',
};

/** A word or two on why a failed analysis stopped: a known cause, else the phase it stopped in. */
export function failureReason(s: AnalysisSummary): string | undefined {
  if (s.state !== 'failed') return undefined;
  const cause = s.error && FAILURE_CAUSES.find(([pattern]) => pattern.test(s.error!))?.[1];
  return cause || (s.phase ? FAILURE_PHASES[s.phase] : undefined);
}

export function stateBadge(s: AnalysisSummary): HTMLElement {
  const reason = failureReason(s);
  const label = reason ? `${STATE_LABEL[s.state]} · ${reason}` : STATE_LABEL[s.state];
  return h(
    'span',
    { class: `badge state-${s.state}`, title: s.error ?? STATE_LABEL[s.state] },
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
  /** Include a link to the viewer. */
  readonly open: boolean;
  /** More buttons, placed before Log so that Log stays last. */
  readonly extra?: readonly HTMLElement[];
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
    s.state === 'failed' && s.error ? `It stopped with: ${s.error}` : undefined,
  ]
    .filter(Boolean)
    .join('\n');
  return h(
    'button',
    { class: 'button small primary', title, onclick },
    watch ? 'Resume watching' : 'Continue',
    pending > 0 && h('span', { class: 'new-count' }, `+${pending.toLocaleString()}`),
  );
}

export function analysisButtons(s: AnalysisSummary, options: ButtonOptions): HTMLElement[] {
  const result: HTMLElement[] = [];
  const button = (label: string, title: string, onclick: () => void, kind = '') =>
    h('button', { class: `button small ${kind}`, title, onclick }, label);
  const next = continueButton(s, () => options.control('resume'));
  if (options.open)
    result.push(
      h(
        'a',
        {
          class: 'button small soft',
          href: `#/analysis/${encodeURIComponent(s.id)}`,
          title: 'Open the goal tree, the details and the timeline',
        },
        'Open',
      ),
    );
  if (s.managed && active(s))
    result.push(
      button(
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
          class: 'button small',
          href: options.exportHref,
          download: '',
          title: 'Download a self-contained HTML page with timeline replay',
        },
        'Export HTML',
      ),
    );
  result.push(...(options.extra ?? []));
  result.push(button('Log', 'Show the analysis log', options.log, 'quiet'));
  return result;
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
