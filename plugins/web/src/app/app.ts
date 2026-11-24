import type { ServiceEvent, ServiceState, Theme } from '../shared/protocol.js';
import { api, ApiError, listen, onUnauthorized, type Connection } from './api.js';
import { h, toast } from './dom.js';
import { overallStatus, recheckAll, statusTooltip } from './health.js';
import { icon, type IconName } from './icons.js';
import { watchCompletions } from './notify.js';
import { tooltipContent } from './tooltip.js';
import { analysesPage } from './pages/analyses.js';
import { analysisPage } from './pages/analysis.js';
import { homePage } from './pages/home.js';
import { sessionsPage } from './pages/sessions.js';
import { openSettings } from './pages/settings.js';
import { mountStatic, type EmbeddedPage } from './static.js';

export interface AppContext {
  state: ServiceState;
  on(listener: (event: ServiceEvent) => void): () => void;
  navigate(hash: string): void;
  /** Opens Settings over the page, at the section with this id when given. */
  openSettings(section?: string): void;
}

/** Renders a page into `container` and returns its cleanup. */
export type Page = (
  container: HTMLElement,
  ctx: AppContext,
  param: string | undefined,
) => (() => void) | void;

const THEMES = ['auto', 'light', 'dark'] as const satisfies readonly Theme[];
const THEME_LABELS: Record<Theme, string> = {
  auto: 'Auto (follows the system)',
  light: 'Light',
  dark: 'Dark',
};
const THEME_ICONS: Record<Theme, IconName> = { auto: 'sun-moon', light: 'sun', dark: 'moon' };
const nextTheme = (theme: Theme): Theme => THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;

const pages: Record<string, Page> = {
  home: homePage,
  sessions: sessionsPage,
  analyses: analysesPage,
  analysis: analysisPage,
};

export function boot() {
  const root = document.getElementById('app')!;
  const embedded = document.getElementById('tracemetis-page');
  if (embedded?.textContent) {
    mountStatic(root, JSON.parse(embedded.textContent) as EmbeddedPage);
    return;
  }
  void mountService(root);
}

function screen(root: HTMLElement, title: string, ...text: string[]) {
  root.replaceChildren(
    h(
      'div',
      { class: 'screen' },
      h('div', { class: 'brand big' }, h('span', { class: 'logo' }), 'TraceMetis'),
      h('h1', null, title),
      text.map((t) => h('p', null, t)),
    ),
  );
}

async function mountService(root: HTMLElement) {
  let state: ServiceState;
  try {
    state = await api.get<ServiceState>('/api/state');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401)
      screen(
        root,
        'Open the link from your terminal',
        'This local service needs the access link that tracemetis printed when it started. ' +
          'The link carries an access token that keeps other websites out.',
        'Run "tracemetis serve" again if you no longer have it; while the service runs, it prints the link again.',
      );
    else screen(root, 'The service is not reachable', (error as Error).message);
    return;
  }

  const listeners = new Set<(event: ServiceEvent) => void>();
  const ctx: AppContext = {
    state,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    navigate(hash) {
      location.hash = hash;
    },
    openSettings(section) {
      openSettings(ctx, section);
    },
  };
  watchCompletions(ctx.on, (s) => ctx.navigate(`#/analysis/${encodeURIComponent(s.id)}`));
  const viewer = state.mode === 'viewer';
  const link = (hash: string, name: IconName, label: string, title: string) =>
    h('a', { href: `#/${hash}`, 'data-page': hash, title }, icon(name), label);
  const nav = h(
    'nav',
    { class: 'tabs' },
    !viewer && [
      link(
        'home',
        'home',
        'Home',
        'Scan for sessions, see their sources and set up analysis engines',
      ),
      link(
        'sessions',
        'comment-discussion',
        'Sessions',
        'Agent sessions found on this computer; start analyses here',
      ),
      link(
        'analyses',
        'type-hierarchy',
        'Analyses',
        'Every analysis with its progress, grouped by session',
      ),
    ],
  );
  let reach: Connection = 'open';
  // The temporary viewer checks no logins, so only the service counts there.
  const health = () => (viewer ? undefined : ctx.state.health);
  const connection = h('button', {
    type: 'button',
    class: 'health-item conn',
    'aria-live': 'polite',
    onclick: () => viewer || reach !== 'open' || recheckAll(),
  });
  tooltipContent(connection, () => statusTooltip(reach, health()));
  const notice = h('div', { class: 'conn-notice', role: 'alert', hidden: true });
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const renderNotice = () => {
    clearTimeout(noticeTimer);
    if (reach === 'open') {
      notice.hidden = true;
      return;
    }
    notice.dataset.kind = reach;
    notice.replaceChildren(
      ...(reach === 'unauthorized'
        ? [
            h('b', null, 'Access expired'),
            h(
              'span',
              null,
              'The service no longer accepts this page’s access token, as after "tracemetis serve --rotate_token". ' +
                'Open the address it printed in your terminal; this page reconnects once that address is open.',
            ),
          ]
        : [
            h('b', null, 'Service not reachable'),
            h(
              'span',
              null,
              'Reconnecting… If TraceMetis stopped, run "tracemetis serve" again; nothing you started is lost.',
            ),
          ]),
    );
    // A dropped connection that comes back at once, as during a restart, is not worth a notice.
    if (reach === 'unauthorized') notice.hidden = false;
    else noticeTimer = setTimeout(() => (notice.hidden = false), 2500);
  };
  const setReach = (next: Connection) => {
    if (next === reach) return;
    reach = next;
    renderHealth();
    renderNotice();
  };
  const renderHealth = () => {
    const status = overallStatus(reach, health());
    connection.replaceChildren(status.label, h('span', { class: `light ${status.light}` }));
  };
  renderHealth();
  onUnauthorized(() => setReach('unauthorized'));
  const themeButton = h('button', {
    type: 'button',
    class: 'icon-button round',
    onclick: () => void cycleTheme(),
  });
  const renderTheme = () => {
    const theme = ctx.state.theme;
    const label = `Theme: ${THEME_LABELS[theme]}; click for ${THEME_LABELS[nextTheme(theme)]}`;
    if (theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    themeButton.replaceChildren(icon(THEME_ICONS[theme]));
    themeButton.title = label;
    themeButton.setAttribute('aria-label', label);
  };
  async function cycleTheme() {
    themeButton.disabled = true;
    try {
      ctx.state = await api.put<ServiceState>('/api/theme', {
        theme: nextTheme(ctx.state.theme),
      });
      renderHealth();
      renderTheme();
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      themeButton.disabled = false;
    }
  }
  renderTheme();
  const header = h(
    'header',
    { class: 'top' },
    h(
      'a',
      {
        class: 'brand',
        href: viewer ? '#' : '#/',
        title: viewer ? 'TraceMetis' : 'TraceMetis: scan sessions and set up analysis engines',
      },
      h('span', { class: 'logo' }),
      'TraceMetis',
    ),
    nav,
    h('span', { class: 'grow' }),
    viewer &&
      h(
        'span',
        { class: 'note', title: 'Started by an analyze command; it stops when the analysis ends' },
        'Temporary viewer',
      ),
    connection,
    h(
      'span',
      { class: 'top-actions' },
      themeButton,
      !viewer &&
        h(
          'button',
          {
            type: 'button',
            class: 'icon-button round',
            title: 'Settings: agents, models, providers and budgets for new analyses',
            'aria-label': 'Settings',
            onclick: () => openSettings(ctx),
          },
          icon('settings'),
        ),
    ),
  );
  const main = h('main', { class: 'page' });
  root.replaceChildren(header, notice, main);

  listen<ServiceEvent>(
    '/api/events',
    (event) => {
      if (event.type === 'state') ctx.state = event.state;
      if (event.type === 'scan') ctx.state = { ...ctx.state, scan: event.scan };
      if (event.type === 'health') ctx.state = { ...ctx.state, health: event.health };
      if (event.type === 'sessions') ctx.state = { ...ctx.state, sessionCounts: event.counts };
      if (event.type === 'analyses')
        ctx.state = { ...ctx.state, analysisCount: event.analyses.length };
      if (event.type === 'state' || event.type === 'health') renderHealth();
      if (event.type === 'state') renderTheme();
      for (const listener of listeners) listener(event);
    },
    setReach,
  );

  /** Nothing was ever scanned or added, so the lists have nothing to show yet. */
  const fresh = () => !Object.values(ctx.state.sessionCounts).some(Boolean);
  let cleanup: (() => void) | void;
  const route = () => {
    const [name, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
    if (!viewer && name === 'settings') {
      location.replace('#/');
      openSettings(ctx);
      return;
    }
    let page = name && pages[name] ? name : undefined;
    if (viewer) {
      if (!page && ctx.state.focus) {
        location.replace(`#/analysis/${encodeURIComponent(ctx.state.focus)}`);
        return;
      }
      if (page !== 'analysis') page = 'analyses';
    } else if (
      !page ||
      (page === 'sessions' && fresh()) ||
      (page === 'analyses' && fresh() && !ctx.state.analysisCount)
    ) {
      // Otherwise a tab whose address is already shown would not open its page later.
      if (name) history.replaceState(null, '', '#/');
      page = 'home';
    }
    cleanup?.();
    for (const a of nav.querySelectorAll<HTMLElement>('a'))
      a.classList.toggle(
        'on',
        a.dataset.page === page || (page === 'analysis' && a.dataset.page === 'analyses'),
      );
    main.className = `page page-${page}`;
    main.replaceChildren();
    const param = rest.length ? decodeURIComponent(rest.join('/')) : undefined;
    cleanup = pages[page]!(main, ctx, param);
  };
  window.addEventListener('hashchange', route);
  route();
}
