import {
  scanBusy,
  type ScanProgress,
  type ServiceEvent,
  type ServiceState,
} from '../shared/protocol.js';
import { api, ApiError, listen, onUnauthorized, requestsIdle, type Connection } from './api.js';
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
import { languageButton, themeButton } from './theme.js';
import { adoptUiLanguage, onUiLanguageSwitch, setUiLanguage, t, type UiLanguage } from './i18n.js';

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
      text.map((line) => h('p', null, line)),
    ),
  );
}

/** Why Sessions and Analyses have nothing to open yet. */
function nothingScanned(scan: ScanProgress): string {
  if (scanBusy(scan)) return t('shell.nothing.scanning');
  if (scan.state === 'done' && !scan.found) return t('shell.nothing.foundNone');
  return t('shell.nothing.notScanned');
}

async function mountService(root: HTMLElement) {
  let state: ServiceState;
  try {
    state = await api.get<ServiceState>('/api/state');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401)
      screen(root, t('shell.locked.title'), t('shell.locked.text'), t('shell.locked.hint'));
    else screen(root, t('shell.unreachable.title'), (error as Error).message);
    return;
  }
  adoptUiLanguage(state.uiLanguage);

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
  /** Nothing was ever scanned or added, so the lists have nothing to show yet. */
  const fresh = () => !Object.values(ctx.state.sessionCounts).some(Boolean);
  /** The page `name` has nothing to show yet, so Home opens in its place. */
  const empty = (name: string) =>
    (name === 'sessions' && fresh()) ||
    (name === 'analyses' && fresh() && !ctx.state.analysisCount);
  const link = (hash: string, name: IconName, label: string, title: string) =>
    h(
      'a',
      {
        href: `#/${hash}`,
        'data-page': hash,
        title,
        onclick: (event: Event) => {
          if (!empty(hash)) return;
          event.preventDefault();
          toast(nothingScanned(ctx.state.scan));
        },
      },
      icon(name),
      label,
    );
  const buildNav = () =>
    h(
      'nav',
      { class: 'tabs' },
      !viewer && [
        link('home', 'home', t('shell.nav.home'), t('shell.nav.homeTitle')),
        link(
          'sessions',
          'comment-discussion',
          t('shell.nav.sessions'),
          t('shell.nav.sessionsTitle'),
        ),
        link('analyses', 'type-hierarchy', t('shell.nav.analyses'), t('shell.nav.analysesTitle')),
      ],
    );
  let nav = buildNav();
  let reach: Connection = 'open';
  // The temporary viewer checks no logins, so only the service counts there.
  const health = () => (viewer ? undefined : ctx.state.health);
  const buildConnection = () => {
    const element = h('button', {
      type: 'button',
      class: 'health-item conn',
      'aria-live': 'polite',
      onclick: () => viewer || reach !== 'open' || recheckAll(),
    });
    tooltipContent(element, () => statusTooltip(reach, health()));
    return element;
  };
  let connection = buildConnection();
  const buildNotice = () => h('div', { class: 'conn-notice', role: 'alert', hidden: true });
  let notice = buildNotice();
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
        ? [h('b', null, t('shell.notice.expired')), h('span', null, t('shell.notice.expiredText'))]
        : [
            h('b', null, t('shell.notice.offline')),
            h('span', null, t('shell.notice.offlineText')),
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
  const buildTheme = () =>
    themeButton(async (next) => {
      try {
        ctx.state = await api.put<ServiceState>('/api/theme', { theme: next });
        renderHealth();
        theme.show(ctx.state.theme);
      } catch (error) {
        toast((error as Error).message, 'error');
      }
    });
  let theme = buildTheme();
  theme.show(ctx.state.theme);
  const chooseLanguage = async (next: UiLanguage) => {
    try {
      ctx.state = await api.put<ServiceState>('/api/ui-language', { uiLanguage: next });
    } catch (error) {
      toast((error as Error).message, 'error');
      return;
    }
    await setUiLanguage(next);
  };
  const buildHeader = () =>
    h(
      'header',
      { class: 'top' },
      h(
        'a',
        {
          class: 'brand',
          href: viewer ? '#' : '#/',
          title: viewer ? 'TraceMetis' : t('shell.brandTitle'),
        },
        h('span', { class: 'logo' }),
        'TraceMetis',
      ),
      nav,
      h('span', { class: 'grow' }),
      viewer &&
        h('span', { class: 'note', title: t('shell.viewer.title') }, t('shell.viewer.label')),
      connection,
      h(
        'span',
        { class: 'top-actions' },
        theme.element,
        languageButton(chooseLanguage),
        !viewer &&
          h(
            'button',
            {
              type: 'button',
              class: 'icon-button round',
              'data-tour': 'settings',
              title: t('shell.settings.title'),
              'aria-label': t('shell.settings.label'),
              onclick: () => openSettings(ctx),
            },
            icon('settings'),
          ),
      ),
    );
  let header = buildHeader();
  let main = h('main', { class: 'page' });
  const place = () => root.replaceChildren(header, notice, main);
  place();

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
      if (event.type === 'state') theme.show(ctx.state.theme);
      for (const listener of listeners) listener(event);
    },
    setReach,
  );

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
    } else if (!page || empty(page)) {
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

  /**
   * Shows a new interface language without reloading, which would blank the window first: the
   * header and the page are built again out of sight and take the old ones' place once the page
   * has loaded, so the window changes in one step.
   */
  onUiLanguageSwitch(async (apply) => {
    const before = cleanup;
    const { offsetLeft, offsetTop, offsetWidth } = main;
    const y = scrollY;
    apply();
    cleanup = undefined;
    nav = buildNav();
    connection = buildConnection();
    notice = buildNotice();
    theme = buildTheme();
    theme.show(ctx.state.theme);
    header = buildHeader();
    main = h('main', { class: 'page' });
    renderHealth();
    renderNotice();
    // Laid out like the shown page, so that what measures itself measures right.
    Object.assign(main.style, {
      position: 'absolute',
      left: `${offsetLeft}px`,
      top: `${offsetTop}px`,
      width: `${offsetWidth}px`,
      visibility: 'hidden',
    });
    main.inert = true;
    root.append(main);
    route();
    await loaded(main);
    before?.();
    main.removeAttribute('style');
    main.inert = false;
    place();
    window.scrollTo(scrollX, y);
  });
}

/**
 * Resolves once a page built out of sight shows its data: no request waits and nothing in it
 * changed for a moment. A page that keeps changing is taken as it is after a second and a half.
 */
async function loaded(element: HTMLElement): Promise<void> {
  let done = false;
  const quiet = async () => {
    while (!done) {
      await requestsIdle();
      const changed = await new Promise<boolean>((resolve) => {
        const observer = new MutationObserver(() => {
          observer.disconnect();
          clearTimeout(timer);
          resolve(true);
        });
        observer.observe(element, { childList: true, subtree: true, characterData: true });
        const timer = setTimeout(() => {
          observer.disconnect();
          resolve(false);
        }, 80);
      });
      if (!changed) return;
    }
  };
  await Promise.race([quiet(), new Promise((resolve) => setTimeout(resolve, 1500))]);
  done = true;
}
