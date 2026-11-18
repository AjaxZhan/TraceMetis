import {
  estimateTokens,
  type AnalysisSummary,
  type ConfigView,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { compact, h, modal, plural, toast } from '../dom.js';
import { agentPicker, prefilled } from './agent-picker.js';

const ACTIVE_MS = 10 * 60 * 1000;

/** Written to in the last 10 minutes, so its agent probably still works. */
export const isActive = (s: SessionEntry) =>
  !!s.updatedAt && Date.now() - Date.parse(s.updatedAt) < ACTIVE_MS;

/** Why a session cannot be analyzed, if it cannot. */
export function blocked(s: SessionEntry): string | undefined {
  if (s.error) return s.error;
  if (!s.conversion) return 'Not converted yet';
  if (s.conversion.sessions > 1) return 'The file contains several sessions';
  if (!s.conversion.actions) return 'The session has no actions';
  return undefined;
}

export const basename = (path: string | undefined) =>
  path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '';

export function tokens(list: readonly SessionEntry[]) {
  return list.reduce(
    (sum, s) => {
      const e = estimateTokens(s.conversion);
      return { input: sum.input + e.input, output: sum.output + e.output };
    },
    { input: 0, output: 0 },
  );
}

const estimateNote = (t: { input: number; output: number }) =>
  h(
    'p',
    { class: 'estimate' },
    h('b', null, `About ${compact(t.input)} input and ${compact(t.output)} output tokens.`),
    ' This is a rough formula over the session size, for reference only; actual usage depends on the model and can differ a lot.',
  );

/** Follow or stop following a session; `changed` runs once the service has it. */
export function followButton(s: SessionEntry, changed: () => void): HTMLElement {
  return h(
    'button',
    {
      class: `button small follow${s.follow ? ' following' : ''}`,
      'aria-pressed': String(!!s.follow),
      title: s.follow
        ? 'Following: new actions are added to the latest analysis by themselves, at once when 22 have gathered, otherwise once the log has been quiet for a minute. Click to stop following.'
        : 'Follow this session: whenever new actions appear, continue the latest analysis by itself instead of waiting for Continue.',
      onclick: () =>
        void api
          .post(`/api/sessions/${encodeURIComponent(s.id)}/follow`, { follow: !s.follow })
          .then(changed)
          .catch((error: Error) => toast(error.message, 'error')),
    },
    s.follow && h('span', { class: 'live-dot' }),
    s.follow ? 'Following' : 'Follow',
  );
}

/**
 * Watch live for a session the agent still writes to. It goes on with `target`, the analysis
 * shown or the latest one, keeping its tree; a session without a usable tree starts a new one.
 * A stopped live analysis already offers Resume watching, so it gets no second button.
 */
export function watchButton(
  ctx: AppContext,
  s: SessionEntry,
  target: AnalysisSummary | undefined,
  options: StartOptions,
): HTMLElement | undefined {
  if (target?.mode === 'live' && target.state !== 'complete') return undefined;
  const keep = !!target && target.batches > 0;
  return h(
    'button',
    {
      class: 'button small live',
      title: keep
        ? 'The agent wrote to this session in the last 10 minutes: keep this goal tree and add batches to it while the agent works; finished batches are kept. Finish completes it again.'
        : 'The agent wrote to this session in the last 10 minutes: build the tree while it keeps working',
      onclick: () => {
        if (!keep) return startAnalyses(ctx, [s], true, options);
        void api
          .post<AnalysisSummary>(`/api/analyses/${encodeURIComponent(target.id)}/watch`)
          .then((summary) => {
            options.started?.([summary]);
            ctx.navigate(`#/analysis/${encodeURIComponent(summary.id)}`);
          })
          .catch((error: Error) => toast(error.message, 'error'));
      },
    },
    'Watch live',
  );
}

export interface StartOptions {
  /** Analyses each session already has; a repeat is confirmed first. */
  readonly runCount: (s: SessionEntry) => number;
  readonly started?: (started: readonly AnalysisSummary[]) => void;
}

/**
 * Starts complete or live analyses of sessions: warns when a session was analyzed before,
 * then asks for the agents and models, prefilled as Settings ask, and opens the result.
 */
export function startAnalyses(
  ctx: AppContext,
  chosen: readonly SessionEntry[],
  live: boolean,
  options: StartOptions,
) {
  const again = chosen.filter((s) => options.runCount(s) > 0);
  const repeat = chosen.length === 1 && again.length === 1;
  const title = live
    ? 'Watch a running session'
    : repeat
      ? 'Re-analyze this session'
      : chosen.length === 1
        ? 'Analyze this session'
        : `Analyze ${chosen.length} sessions`;
  if (!again.length) {
    chooseAgents(ctx, chosen, live, title, repeat, options);
    return;
  }
  const count = options.runCount(chosen[0]!);
  const proceed = h(
    'button',
    {
      class: 'button primary',
      title: 'Go on to choose the agents; the earlier analyses are kept',
    },
    'Continue',
  );
  const warning = modal(
    h(
      'div',
      { class: 'confirm' },
      h(
        'p',
        { class: 'warn-note' },
        h(
          'b',
          null,
          repeat
            ? `This session was analyzed ${count === 1 ? 'once' : `${count} times`} before. `
            : `${again.length} of these sessions were analyzed before. `,
        ),
        'Starting creates another, separate analysis and repeats every model call; earlier analyses are kept and stay available.',
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: 'Close without starting anything',
            onclick: () => warning.close(),
          },
          'Cancel',
        ),
        proceed,
      ),
    ),
    { title },
  );
  proceed.addEventListener('click', () => {
    warning.close();
    chooseAgents(ctx, chosen, live, title, repeat, options);
  });
}

function chooseAgents(
  ctx: AppContext,
  chosen: readonly SessionEntry[],
  live: boolean,
  title: string,
  repeat: boolean,
  options: StartOptions,
) {
  const t = tokens(chosen);
  const start = h(
    'button',
    { class: 'button primary', disabled: true, title: 'Loading the agents…' },
    live
      ? 'Start watching'
      : repeat
        ? 'Start a new analysis'
        : chosen.length === 1
          ? 'Start analysis'
          : `Start ${chosen.length} analyses`,
  );
  let picker: ReturnType<typeof agentPicker> | undefined;
  const agents = h('div', { class: 'agents-choice' }, h('p', { class: 'muted' }, 'Loading…'));
  const note = h('span', { class: 'muted small' });
  const checked = () => {
    const problem = picker?.problem();
    start.disabled = !picker || !!problem;
    start.title =
      problem ??
      (live
        ? 'Start building the tree now and keep adding to it while the agent works'
        : 'Start the analysis with these agents; it runs in the background');
  };
  const show = (view: ConfigView) => {
    if (!picker) {
      const { choices, from } = prefilled(view);
      picker = agentPicker(choices, checked);
      note.textContent =
        from === 'last'
          ? 'Prefilled with the choices of your last analysis.'
          : 'Prefilled from Settings.';
      agents.replaceChildren(picker.element);
    }
    picker.show(view);
    checked();
  };
  const load = () =>
    api.get<ConfigView>('/api/config').then(show, (error: unknown) => {
      agents.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    });
  // Providers and models added in Settings, in another tab, show up here.
  const off = ctx.on((event) => {
    if (event.type === 'config') void load();
  });
  void load();
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      live
        ? [
            h(
              'p',
              null,
              'TraceMetis re-reads this session every few seconds and adds a batch to the tree whenever enough new actions arrive. The agent’s session is only read, never changed.',
            ),
            h(
              'p',
              null,
              'Stop watching at any time. Choose Finish when the agent is done to complete the tree and write the details.',
            ),
          ]
        : h(
            'p',
            null,
            `Each session is analyzed separately with the agents and models below. Analyses run two at a time, and you can watch every tree being built.`,
          ),
      h(
        'ul',
        { class: 'confirm-list' },
        chosen
          .slice(0, 12)
          .map((s) =>
            h(
              'li',
              null,
              h('span', { class: 'title' }, s.title ?? basename(s.path)),
              h('span', { class: 'muted' }, ` · ${plural(s.conversion?.actions ?? 0, 'action')}`),
            ),
          ),
        chosen.length > 12 && h('li', { class: 'muted' }, `and ${chosen.length - 12} more`),
      ),
      estimateNote(t),
      h(
        'section',
        { class: 'agents-section' },
        h(
          'div',
          { class: 'agents-head' },
          h('h3', null, 'Agents and models'),
          h('span', { class: 'grow' }),
          h(
            'a',
            {
              class: 'button small quiet',
              href: '#/settings',
              target: '_blank',
              rel: 'opener',
              title: 'Opens Settings in a new tab; saved changes show up here',
            },
            'Manage providers',
          ),
        ),
        note,
        agents,
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: 'Close without starting anything',
            onclick: () => dialog.close(),
          },
          'Cancel',
        ),
        start,
      ),
    ),
    { title, wide: true, onClose: off },
  );
  start.addEventListener('click', async () => {
    if (!picker) return;
    start.disabled = true;
    try {
      const started = await api.post<AnalysisSummary[]>('/api/analyses', {
        sessions: chosen.map((s) => s.id),
        ...(live ? { live: true } : {}),
        agents: picker.value(),
      });
      dialog.close();
      options.started?.(started);
      ctx.navigate(
        started.length === 1 ? `#/analysis/${encodeURIComponent(started[0]!.id)}` : '#/analyses',
      );
    } catch (error) {
      checked();
      toast((error as Error).message, 'error');
    }
  });
}
