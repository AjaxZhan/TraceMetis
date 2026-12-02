import {
  AGENT_FORMATS,
  AGENT_NAMES,
  scanBusy,
  type ConfigOption,
  type ConfigView,
  type ConsentState,
  type HealthEntry,
  type ScanProgress,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext, Page } from '../app.js';
import { availabilityTest } from '../connectivity.js';
import { h, modal, plural, relative, replace, stamp, toast } from '../dom.js';
import { agentAction, healthButton, recheck, recheckAll } from '../health.js';
import { icon } from '../icons.js';
import { FORMAT_LOGOS, logo, type LogoName } from '../logos.js';
import { offerTour, resetTours, startTour, stopTour, type TourStep } from '../tour.js';
import { addSession } from './add-session.js';
import { providerRows } from './providers.js';
import { SOURCES, openSources } from './sources.js';
import { scanHost } from './ssh.js';

type Steps = readonly (readonly [step: string, command: string])[];

/** Agents that can run analyses, by their configuration ids, and how to log in to each. */
const ENGINES: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly logo: LogoName;
      readonly login?: Steps;
    }
  >
> = {
  claude: {
    name: 'Claude Code',
    logo: 'claude-code',
    login: [['Run', 'claude auth login']],
  },
  codex: {
    name: 'Codex',
    logo: 'codex',
    login: [['Run', 'codex login']],
  },
  pi: { name: 'Pi', logo: 'pi' },
  cursor: {
    name: 'Cursor',
    logo: 'cursor',
    login: [['Run', 'npx agent-sdk login']],
  },
  codebuddy: { name: 'CodeBuddy', logo: 'codebuddy' },
  antigravity: {
    name: 'Antigravity',
    logo: 'antigravity',
    login: [['Run', 'agy']],
  },
};

/** The folders a scan reads for every agent, and where it keeps what it converts. */
function showScope(ctx: AppContext) {
  const roots = ctx.state.scanRoots;
  const dialog = modal(
    h(
      'div',
      { class: 'scope' },
      h(
        'p',
        { class: 'scope-intro' },
        'A scan reads the session logs in the folders below, and the names Codex, each Cursor app and Antigravity keep for those sessions. Nothing is uploaded.',
      ),
      h(
        'dl',
        { class: 'scope-list' },
        AGENT_FORMATS.map((f) => [
          h(
            'dt',
            null,
            AGENT_NAMES[f],
            h(
              'button',
              {
                type: 'button',
                class: 'link scope-edit',
                title: `Change the folders a scan reads for ${AGENT_NAMES[f]}`,
                onclick: () => {
                  dialog.close();
                  openSources(ctx, f);
                },
              },
              'Edit',
            ),
          ),
          h(
            'dd',
            null,
            (roots[f] ?? []).map((root) => h('code', null, root)),
          ),
        ]),
        h('dt', null, 'Converted sessions are kept in'),
        h('dd', null, h('code', null, `${ctx.state.workDirectory}/sessions`)),
        h('dt', null, 'Logs copied from SSH hosts are kept in'),
        h('dd', null, h('code', null, `${ctx.state.workDirectory}/remote/<host>`)),
      ),
      h(
        'p',
        { class: 'scope-note' },
        'Scanning happens on this computer and calls no model. Once you start an analysis, the sessions you choose are processed by the models you set up.',
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'button primary', onclick: () => dialog.close() }, 'Got it'),
      ),
    ),
    { title: 'Scan scope' },
  );
}

/** Isometric plates with blocks on top, wired to a few nodes: a goal tree being built. */
function illustration(): SVGSVGElement {
  const pts = (...xy: number[]) => xy.reduce((s, v, i) => s + (i % 2 ? ',' : i ? ' ' : '') + v, '');
  const plate = (cx: number, cy: number, w: number, t: number) =>
    `<polygon class="side-l" points="${pts(cx - w, cy, cx, cy + w / 2, cx, cy + w / 2 + t, cx - w, cy + t)}"/>` +
    `<polygon class="side-r" points="${pts(cx, cy + w / 2, cx + w, cy, cx + w, cy + t, cx, cy + w / 2 + t)}"/>` +
    `<polygon class="top" points="${pts(cx, cy - w / 2, cx + w, cy, cx, cy + w / 2, cx - w, cy)}"/>`;
  const block = (x: number, y: number, s: number, height: number, tone: string) => {
    const top = y - height;
    return (
      `<g class="block ${tone}">` +
      `<polygon class="l" points="${pts(x - s, top, x, top + s / 2, x, y + s / 2, x - s, y)}"/>` +
      `<polygon class="r" points="${pts(x, top + s / 2, x + s, top, x + s, y, x, y + s / 2)}"/>` +
      `<polygon class="t" points="${pts(x, top - s / 2, x + s, top, x, top + s / 2, x - s, top)}"/>` +
      '</g>'
    );
  };
  const spark = (x: number, y: number) =>
    `<path class="spark" d="M${x - 4} ${y}h8M${x} ${y - 4}v8"/>`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'hero-art');
  svg.setAttribute('viewBox', '0 0 460 280');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    '<g class="wires">' +
    '<path d="M112 190 72 210H30"/><path d="M348 190l42 21 34-17"/>' +
    '<path d="M262 238l38 19h44"/><path d="M348 140l40-20h26"/><path d="M171 110l-32-16h-22"/>' +
    '</g>' +
    block(22, 211, 8, 4, 'mint') +
    block(430, 192, 8, 4, 'lilac') +
    block(352, 257, 8, 4, 'mint') +
    block(422, 120, 8, 4, 'lilac') +
    block(110, 94, 8, 4, 'lilac') +
    '<g class="plates">' +
    [185, 170, 155, 140].map((cy) => plate(230, cy, 118, 7)).join('') +
    '</g>' +
    block(275, 132, 18, 6, 'mint') +
    block(214, 128, 22, 26, 'lilac') +
    block(185, 145, 18, 6, 'mint') +
    block(248, 147, 22, 26, 'lilac') +
    spark(92, 150) +
    spark(304, 42) +
    spark(420, 252) +
    spark(46, 70);
  return svg;
}

/**
 * The commands that install or log in to an agent, then a check that picks the result up.
 * `failure` says why installing from the page did not work.
 */
function showSteps(
  entry: HealthEntry,
  name: string,
  action: 'install' | 'login',
  steps: Steps,
  failure?: string,
) {
  const dialog = modal(
    h(
      'div',
      { class: 'login-help' },
      failure && h('p', { class: 'login-failure' }, failure),
      h(
        'p',
        { class: 'muted' },
        failure
          ? 'Run it yourself in a terminal on this computer:'
          : 'In a terminal on this computer:',
      ),
      h(
        'ol',
        { class: 'login-steps' },
        steps.map(([step, command]) => h('li', null, step, ' ', h('code', null, command))),
      ),
      h(
        'p',
        { class: 'muted small' },
        action === 'install'
          ? `Once ${name} is installed, check again, then log in if it asks you to. The check spends no tokens.`
          : 'Once you are logged in, check again. The check reads the login on this computer and spends no tokens.',
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'button', onclick: () => dialog.close() }, 'Close'),
        h(
          'button',
          {
            class: 'button primary',
            onclick: () => {
              recheck(entry);
              dialog.close();
            },
          },
          icon('refresh-cw'),
          'Check again',
        ),
      ),
    ),
    { title: action === 'install' ? `Install ${name}` : `Log in to ${name}` },
  );
}

/** Under an agent's name: what fixes it, run by the service when it can. */
function engineAction(ctx: AppContext, entry: HealthEntry, name: string, login: Steps | undefined) {
  const button = (label: string, title: string, onclick: () => void, more = false) =>
    h(
      'button',
      { type: 'button', class: 'home-link engine-help', title, onclick },
      label,
      more && icon('chevron-right'),
    );
  if (entry.state === 'missing' && entry.install) {
    const command = entry.install;
    return button('Install', `Install ${name} on this computer: ${command}`, () =>
      agentAction(ctx, entry, 'install', (failure) =>
        showSteps(entry, name, 'install', [['Run', command]], failure),
      ),
    );
  }
  if (entry.state === 'down' && entry.login) {
    const steps = login ?? [['Run', entry.login]];
    return button('Log in', `Sign in to ${name} in your browser: ${entry.login}`, () =>
      agentAction(ctx, entry, 'login', (failure) =>
        showSteps(entry, name, 'login', steps, failure),
      ),
    );
  }
  if (entry.state === 'down' && login)
    return button(
      'How to log in',
      `How to log in to ${name}`,
      () => showSteps(entry, name, 'login', login),
      true,
    );
  if (entry.state === 'signing-in')
    return h(
      'span',
      { class: 'engine-helps' },
      entry.signInUrl &&
        h(
          'a',
          {
            class: 'home-link engine-help',
            href: entry.signInUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: 'Open the sign-in page again if the browser did not show it',
          },
          'Sign-in page',
          icon('chevron-right'),
        ),
      button('Cancel', `Stop waiting for the ${name} sign-in`, () =>
        agentAction(ctx, entry, 'cancel', (failure) => toast(failure, 'error')),
      ),
    );
  return undefined;
}

function engineRow(
  ctx: AppContext,
  option: ConfigOption,
  entry: HealthEntry | undefined,
): HTMLElement {
  const known = ENGINES[option.id];
  const name = known?.name ?? option.label;
  return h(
    'div',
    { class: entry ? 'engine-row' : 'engine-row unchecked', title: option.description },
    h(
      'span',
      { class: 'engine-badge' },
      known ? logo(known.logo) : option.id.slice(0, 2).toUpperCase(),
    ),
    h(
      'span',
      { class: 'engine-text' },
      h('span', { class: 'engine-name' }, name),
      entry && engineAction(ctx, entry, name, known?.login),
    ),
    h(
      'span',
      { class: 'engine-status' },
      entry
        ? healthButton(entry)
        : h(
            'span',
            {
              class: 'health-state',
              title:
                'TraceMetis cannot check this agent’s login; an analysis that uses it will tell.',
            },
            'No login check',
          ),
    ),
  );
}

/** Where a first visit lands: scanning, adding one file, and what analyses can run on. */
export const homePage: Page = (container, ctx) => {
  /** Set by a scan started here, which then opens the sessions it found. */
  let scanning = false;
  let config: ConfigView | undefined;
  const total = () => Object.values(ctx.state.sessionCounts).reduce((sum, n) => sum + (n ?? 0), 0);
  const added = () => ctx.navigate('#/sessions');

  const scanButton = h(
    'button',
    {
      class: 'button hero-primary',
      title:
        'Find the agent sessions on this computer and convert them locally; nothing is uploaded and no model is called',
      onclick: () => void scan(),
    },
    icon('scan-line'),
    'Scan this computer',
  );
  const hostButton = h(
    'button',
    {
      type: 'button',
      class: 'hero-link',
      title:
        'Copy the session logs of a host in your SSH configuration to this computer and convert them here; no model is called',
      onclick: () =>
        scanHost(ctx, (progress) => {
          scanning = true;
          ctx.state = { ...ctx.state, scan: progress };
          renderStatus();
        }),
    },
    icon('server'),
    'Scan an SSH host',
  );
  const importButton = h(
    'button',
    {
      class: 'button hero-ghost',
      title: 'Add one session log without scanning anything else',
      onclick: () => addSession(added),
    },
    icon('file-text'),
    'Import a single file',
  );
  const status = h('div', { class: 'hero-status', 'aria-live': 'polite' });
  const sourceGrid = h('div', { class: 'tiles' });
  const engineList = h('div', { class: 'engine-list' });
  const engineReady = h('p', { class: 'home-lead' });
  const testButton = h(
    'button',
    {
      type: 'button',
      class: 'button small home-test',
      title:
        'Send the agents and models your settings choose a short message, to check that they answer; uses a very small number of tokens, after you confirm',
      onclick: () => availabilityTest(),
    },
    icon('plug'),
    'Availability test',
  );
  const guideButton = h(
    'button',
    {
      type: 'button',
      class: 'home-link home-manual',
      title:
        'Walk through the important controls of Home again; Sessions and Analyses show theirs again on your next visit',
      onclick: () => {
        resetTours(ctx);
        startTour(ctx, 'home', tourSteps());
      },
    },
    icon('circle-help'),
    'Show the guide again',
  );
  const setup = h(
    'aside',
    {
      class: 'home-side',
      title: 'Analyses call an agent you are logged in to, or a model provider you add.',
    },
    h(
      'div',
      { class: 'home-head' },
      h('h3', null, 'Analysis setup'),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'home-link',
          title:
            'Check every agent login and provider again; a check reads local logins and asks providers for their models, and spends no tokens',
          onclick: () => recheckAll(),
        },
        icon('refresh-cw'),
        'Check again',
      ),
    ),
    engineReady,
    engineList,
    testButton,
  );

  const tourSteps = (): TourStep[] => [
    {
      title: 'Welcome to TraceMetis',
      text: 'TraceMetis turns your agents’ session logs into goal trees: what each task set out to do, and how every step served it. This short guide shows where to start.',
    },
    {
      target: () => scanButton,
      title: 'Scan this computer',
      text: 'Finds the Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi sessions on this computer and converts them here. Nothing is uploaded and no model is called. Sessions opens by itself once some are found.',
    },
    {
      target: () => importButton,
      title: 'Import a single file',
      text: 'Add one session log by its path, without scanning anything else.',
    },
    {
      target: () => hostButton,
      title: 'Scan an SSH host',
      text: 'Sessions on a server? Copy their logs from a host in your SSH configuration and convert them on this computer.',
    },
    {
      target: () => sourceGrid,
      title: 'Session sources',
      text: 'Each tile counts the sessions found for one agent. Click a tile to change the folders a scan reads; View scan scope lists them all.',
    },
    {
      target: () => setup,
      title: 'Analysis setup',
      text: 'Analyses call an agent you are logged in to, or a model provider you add. A green light means ready; Install or Log in fixes the others. Availability test checks that they answer, with a few tokens.',
    },
    {
      target: () => document.querySelector('.top-actions [aria-label="Settings"]'),
      title: 'Settings',
      text: 'Choose the agents, models, providers and budgets that new analyses use.',
    },
    {
      target: () => guideButton,
      title: 'Show the guide again',
      text: 'Sessions and Analyses explain their controls the first time you open them. Click here to see every guide again.',
    },
  ];

  container.append(
    h(
      'section',
      { class: 'hero' },
      h(
        'div',
        { class: 'hero-copy' },
        h('div', { class: 'hero-eyebrow' }, 'Local scan'),
        h('h1', null, 'Find your local sessions'),
        h(
          'p',
          { class: 'hero-lead' },
          'Trace every step of a task from your agents’ session logs.',
          h('br'),
          'Scanning stays on this computer; a model is called only for the sessions you choose.',
        ),
        h('div', { class: 'buttons' }, scanButton, importButton),
        h('div', { class: 'hero-alt' }, 'Sessions on a server? ', hostButton),
        status,
      ),
      illustration(),
    ),
    h(
      'div',
      { class: 'home-columns' },
      h(
        'section',
        { class: 'home-section' },
        h(
          'div',
          { class: 'home-head' },
          h('h2', null, 'Session sources'),
          h('span', { class: 'count-chip' }, AGENT_FORMATS.length),
          h('span', { class: 'grow' }),
          h(
            'button',
            {
              type: 'button',
              class: 'home-link',
              title: 'The folders a scan reads and where it keeps what it converts',
              onclick: () => showScope(ctx),
            },
            icon('shield-check'),
            'View scan scope',
          ),
        ),
        h(
          'p',
          { class: 'home-lead' },
          'TraceMetis reads the session logs on this computer and converts them; then you can pick any session to analyze.',
        ),
        sourceGrid,
        guideButton,
      ),
      setup,
    ),
  );

  function renderSources() {
    replace(
      sourceGrid,
      AGENT_FORMATS.map((f) => {
        const count = ctx.state.sessionCounts[f];
        const custom =
          JSON.stringify(ctx.state.scanRoots[f]) !== JSON.stringify(ctx.state.defaultScanRoots[f]);
        return h(
          'button',
          {
            type: 'button',
            class: 'tile source',
            title: `Where a scan looks for ${AGENT_NAMES[f]} sessions; click to change the folders`,
            onclick: () => openSources(ctx, f),
          },
          h(
            'span',
            { class: 'tile-head' },
            h('span', { class: 'tile-icon brand' }, logo(FORMAT_LOGOS[f])),
            h(
              'span',
              { class: 'tile-text' },
              h('span', { class: 'tile-name' }, AGENT_NAMES[f]),
              h('span', { class: 'tile-sub' }, custom ? 'Custom folders' : SOURCES[f].what),
            ),
          ),
          h(
            'span',
            { class: 'tile-count', title: `${plural(count ?? 0, 'session')} in the list` },
            (count ?? 0).toLocaleString(),
            h('small', null, count === 1 ? 'session' : 'sessions'),
          ),
        );
      }),
    );
  }

  function renderStatus() {
    const s = ctx.state.scan;
    scanButton.disabled = hostButton.disabled = scanBusy(s);
    const open = h(
      'a',
      { href: '#/sessions', title: 'Go to the list of sessions' },
      'Open Sessions',
    );
    if (s.state === 'copying')
      replace(
        status,
        h('span', { class: 'spinner' }),
        s.copy
          ? `Copying from ${s.target}: ${s.copy.files} of ${plural(s.copy.total, 'log')}`
          : `Listing the sessions on ${s.target}…`,
      );
    else if (s.state === 'discovering')
      replace(
        status,
        h('span', { class: 'spinner' }),
        `Looking for sessions${s.target ? ' on ' + s.target : ''}… ${s.found} found`,
      );
    else if (s.state === 'converting')
      replace(
        status,
        h('span', { class: 'spinner' }),
        `Converting ${s.converted + s.failed} of ${s.pending}`,
        h(
          'div',
          { class: 'progress' },
          h('span', {
            style: `width:${s.pending ? Math.round(((s.converted + s.failed) / s.pending) * 100) : 0}%`,
          }),
        ),
      );
    else if (s.state === 'failed')
      replace(
        status,
        h(
          'span',
          { class: 'warn' },
          `Scan${s.target ? ' of ' + s.target : ''} failed: ${s.error ?? 'unknown error'}`,
        ),
      );
    else if (total())
      replace(
        status,
        plural(total(), 'session'),
        ' in your list',
        s.finishedAt &&
          h('span', { title: stamp(s.finishedAt) }, ` · scanned ${relative(s.finishedAt)}`),
        ' · ',
        open,
      );
    else if (s.state === 'done')
      replace(status, 'No sessions were found in the scanned folders. Add a session file instead.');
    else status.replaceChildren();
  }

  function renderEngines() {
    const health = ctx.state.health;
    const agents: readonly ConfigOption[] =
      config?.options.agents ??
      health
        .filter((e) => e.kind === 'agent')
        .map((e) => ({ id: e.id, label: e.id, description: '' }));
    replace(
      engineList,
      agents.map((a) =>
        engineRow(
          ctx,
          a,
          health.find((e) => e.kind === 'agent' && e.id === a.id),
        ),
      ),
      config &&
        providerRows(config, health, (next) => {
          config = next;
          renderEngines();
        }),
    );
    const engines = agents.length + (config?.providers.length ?? 0);
    const ready = engineList.querySelectorAll('.light.ok').length;
    const unchecked = engineList.querySelectorAll('.engine-row.unchecked').length;
    engineReady.textContent =
      `${ready} of ${plural(engines - unchecked, 'engine')} ready` +
      (unchecked ? ` · ${unchecked} not checked` : '');
  }

  async function scan() {
    try {
      if (!ctx.state.consent.granted) {
        const consent = await api.post<ConsentState>('/api/consent', { granted: true });
        ctx.state = { ...ctx.state, consent };
      }
      scanning = true;
      ctx.state = { ...ctx.state, scan: await api.post<ScanProgress>('/api/sessions/scan') };
      renderStatus();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  const loadConfig = () =>
    api.get<ConfigView>('/api/config').then(
      (view) => {
        config = view;
        renderEngines();
      },
      (error: unknown) => toast((error as Error).message, 'error'),
    );

  const off = ctx.on((event) => {
    if (event.type === 'scan') {
      renderStatus();
      // Once discovery ends the list has its sessions, which convert on the Sessions page.
      const listed = event.scan.state === 'converting' || event.scan.state === 'done';
      if (scanning && listed && total()) {
        scanning = false;
        ctx.navigate('#/sessions');
      }
    } else if (event.type === 'sessions') {
      renderSources();
      renderStatus();
    } else if (event.type === 'health') renderEngines();
    else if (event.type === 'config') void loadConfig();
    else if (event.type === 'state') {
      renderSources();
      renderStatus();
      renderEngines();
    }
  });
  const timer = setInterval(renderStatus, 60_000);
  renderSources();
  renderStatus();
  renderEngines();
  void loadConfig();
  const guide = setTimeout(() => offerTour(ctx, 'home', tourSteps), 400);
  return () => {
    off();
    clearInterval(timer);
    clearTimeout(guide);
    stopTour('home');
  };
};
