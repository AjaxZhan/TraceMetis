import type { ServiceEvent, ServiceState, Theme } from '../shared/protocol.js';
import { api, ApiError, listen } from './api.js';
import { h, toast } from './dom.js';
import { overallStatus, recheckAll, statusTooltip } from './health.js';
import { icon, type IconName } from './icons.js';
import { tooltipContent } from './tooltip.js';
import { analysesPage } from './pages/analyses.js';
import { analysisPage } from './pages/analysis.js';
import { sessionsPage } from './pages/sessions.js';
import { settingsPage } from './pages/settings.js';
import { mountStatic, type EmbeddedPage } from './static.js';

export interface AppContext {
  state: ServiceState;
  on(listener: (event: ServiceEvent) => void): () => void;
  navigate(hash: string): void;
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
const THEME_ICONS: Record<Theme, IconName> = { auto: 'monitor', light: 'sun', dark: 'moon' };
const nextTheme = (theme: Theme): Theme => THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;

const pages: Record<string, Page> = {
  sessions: sessionsPage,
  analyses: analysesPage,
  analysis: analysisPage,
  settings: settingsPage,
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
          'The link contains a one-time token that keeps other websites out.',
        'Run "tracemetis serve" again if you no longer have it.',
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
  };
  const viewer = state.mode === 'viewer';
  const link = (hash: string, name: IconName, label: string, title: string) =>
    h('a', { href: `#/${hash}`, 'data-page': hash, title }, icon(name), label);
  const nav = h(
    'nav',
    { class: 'tabs' },
    !viewer && [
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
      link(
        'settings',
        'settings-gear',
        'Settings',
        'Agents, models, providers and budgets for new analyses',
      ),
    ],
  );
  let connected = true;
  // The temporary viewer checks no logins, so only the service counts there.
  const health = () => (viewer ? undefined : ctx.state.health);
  const connection = h('button', {
    type: 'button',
    class: 'health-item conn',
    'aria-live': 'polite',
    onclick: () => viewer || recheckAll(),
  });
  tooltipContent(connection, () => statusTooltip(connected, health()));
  const renderHealth = () => {
    const status = overallStatus(connected, health());
    connection.replaceChildren(status.label, h('span', { class: `light ${status.light}` }));
  };
  renderHealth();
  const themeButton = h('button', {
    type: 'button',
    class: 'icon-button theme',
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
        href: viewer ? '#' : '#/sessions',
        title: viewer ? 'TraceMetis' : 'TraceMetis: go to Sessions',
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
    themeButton,
  );
  const main = h('main', { class: 'page' });
  root.replaceChildren(header, main);

  listen<ServiceEvent>(
    '/api/events',
    (event) => {
      if (event.type === 'state') ctx.state = event.state;
      if (event.type === 'scan') ctx.state = { ...ctx.state, scan: event.scan };
      if (event.type === 'health') ctx.state = { ...ctx.state, health: event.health };
      if (event.type === 'state' || event.type === 'health') renderHealth();
      if (event.type === 'state') renderTheme();
      for (const listener of listeners) listener(event);
    },
    (open) => {
      connected = open;
      renderHealth();
    },
  );

  let cleanup: (() => void) | void;
  const route = () => {
    const [name, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
    let page = name && pages[name] ? name : undefined;
    if (!page) {
      if (viewer && ctx.state.focus) {
        location.replace(`#/analysis/${encodeURIComponent(ctx.state.focus)}`);
        return;
      }
      page = viewer ? 'analyses' : 'sessions';
    }
    if (viewer && page !== 'analysis' && page !== 'analyses') page = 'analyses';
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
