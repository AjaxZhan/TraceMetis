import {
  AGENT_FORMATS,
  AGENT_NAMES,
  scanBusy,
  type AgentFormat,
  type AnalysisSummary,
  type ConfigView,
  type ConsentState,
  type ScanProgress,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { bytes, compact, h, plural, relative, replace, stamp, toast } from '../dom.js';
import { icon, iconic } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { offerTour, stopTour, type TourStep } from '../tour.js';
import { addSession } from './add-session.js';
import { hostChip, saveScanTarget, savedScanTarget, scanHost, targetSelect } from './ssh.js';
import {
  STATE_LABEL,
  active,
  continueButton,
  errorBlock,
  projectKey,
  runsBySession,
  sessionRunsHref,
} from './common.js';
import { showSessionActions, type ViewOption } from './session-actions.js';
import {
  basename,
  blocked,
  followButton,
  isActive,
  lastLanguage,
  startAnalyses,
  tokens,
  watchButton,
  type StartOptions,
} from './start.js';

const PAGE = 200;

const COLLAPSED_KEY = 'tracemetis.sessions.collapsed';
const groupKey = projectKey;
/** The location filter: every session, this computer's, or one host's as `ssh:<host>`. */
type Location = 'all' | 'local' | `ssh:${string}`;

const LOCAL_SCAN =
  'Look again for Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi sessions on this computer and convert new or grown logs; no model is called';
const remoteScan = (host: string) =>
  `Look again for sessions on ${host}, copy new and grown logs to this computer and convert them here; no model is called`;

export const sessionsPage: Page = (container, ctx) => {
  let sessions: readonly SessionEntry[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  /** The analysis running or queued for a session; a second one is not started. */
  const busy = (s: SessionEntry) => runs.get(s.id)?.find(active);
  const startable = (s: SessionEntry) => !blocked(s) && !busy(s);
  const startOptions: StartOptions = {
    runCount: (s) => Math.max(runs.get(s.id)?.length ?? 0, s.analyses.length),
    lastLanguage: (s) => lastLanguage(runs.get(s.id)),
  };
  let loaded = false;
  let limit = PAGE;
  const selected = new Set<string>();
  /** Analyses run at once: Settings' number, and the most a start may ask for. */
  let concurrency = { saved: 2, max: 8 };
  /** The bar's choice for the current selection; the saved number until one is made. */
  let parallel: number | undefined;
  const filter = {
    q: '',
    agent: 'all' as 'all' | AgentFormat,
    where: 'all' as Location,
    subagents: false,
    active: false,
  };

  const scanStatus = h('div', { class: 'scan-status' });
  /** The SSH host Rescan reads; this computer when unset. */
  let scanTarget: string | undefined;
  const scanButton = h(
    'button',
    { class: 'button', title: LOCAL_SCAN, onclick: () => void scan(scanTarget) },
    'Rescan',
  );
  const scanWhere = targetSelect({
    label: 'Where Rescan looks for sessions',
    value: savedScanTarget(),
    onchange: (target) => {
      scanTarget = target;
      saveScanTarget(target);
      scanButton.title = target ? remoteScan(target) : LOCAL_SCAN;
    },
  });
  const consentBox = h('div');
  const listBox = h('div', { class: 'session-list' });
  // A click anywhere in a checkbox's cell toggles it.
  listBox.addEventListener('click', (event) => {
    const target = event.target as Element;
    if (target instanceof HTMLInputElement) return;
    const box = target.closest('.c-check')?.querySelector('input');
    if (box && !box.disabled) box.click();
  });
  const bar = h('div', { class: 'selection-bar', hidden: true });
  const addButton = h(
    'button',
    {
      class: 'button',
      title: 'Add one session log by typing its path; no model is called',
      onclick: () =>
        addSession((entry) => {
          selected.add(entry.id);
          void load();
        }),
    },
    icon('plus'),
    'Add session',
  );

  const search = h('input', {
    type: 'search',
    placeholder: 'Search title, project or file',
    'aria-label': 'Search sessions',
    oninput: () => {
      filter.q = search.value.trim().toLowerCase();
      limit = PAGE;
      renderList();
    },
  });
  const agent = h(
    'select',
    {
      'aria-label': 'Agent',
      onchange: () => {
        filter.agent = agent.value as typeof filter.agent;
        renderList();
      },
    },
    h('option', { value: 'all' }, 'All agents'),
    AGENT_FORMATS.map((f) => h('option', { value: f }, AGENT_NAMES[f])),
  );
  /** Shown once sessions come from SSH hosts; lists the hosts they come from. */
  const hostFilter = h('select', {
    'aria-label': 'Location',
    title: 'Sessions of this computer or of one SSH host',
    hidden: true,
    onchange: () => {
      filter.where = hostFilter.value as Location;
      limit = PAGE;
      renderList();
    },
  });
  const renderLocations = () => {
    const hosts = [...new Set(sessions.flatMap((s) => (s.remote ? [s.remote.target] : [])))].sort();
    hostFilter.hidden = !hosts.length;
    if (filter.where.startsWith('ssh:') && !hosts.includes(filter.where.slice(4)))
      filter.where = 'all';
    replace(
      hostFilter,
      h('option', { value: 'all' }, 'All locations'),
      h('option', { value: 'local' }, 'Local'),
      hosts.map((host) => h('option', { value: `ssh:${host}` }, host)),
    );
    hostFilter.value = filter.where;
  };
  const toggle = (label: string, key: 'subagents' | 'active', title: string) => {
    const input = h('input', {
      type: 'checkbox',
      onchange: () => {
        filter[key] = input.checked;
        renderList();
      },
    });
    return h('label', { class: 'check', title }, input, label);
  };
  const shown = h('span', { class: 'muted small' });
  /** Working directories whose sessions are folded away, kept across visits. */
  const collapsed = new Set<string>(
    (() => {
      try {
        return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[];
      } catch {
        return [];
      }
    })(),
  );
  const saveCollapsed = () => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Private windows may refuse storage; folding still works for this visit.
    }
  };
  const foldAll = (fold: boolean) => {
    for (const s of visible()) {
      if (fold) collapsed.add(groupKey(s));
      else collapsed.delete(groupKey(s));
    }
    saveCollapsed();
    renderList();
  };
  const filters = h(
    'div',
    { class: 'filters' },
    search,
    agent,
    hostFilter,
    toggle('Active now', 'active', 'Sessions written to in the last 10 minutes'),
    toggle('Subagent sessions', 'subagents', 'Include sessions that another agent started'),
    h('span', { class: 'grow' }),
    shown,
    h(
      'button',
      {
        class: 'button small quiet iconic',
        onclick: () => foldAll(true),
        title: 'Fold every directory',
      },
      iconic('collapse-all', 'Collapse all'),
    ),
    h(
      'button',
      {
        class: 'button small quiet iconic',
        onclick: () => foldAll(false),
        title: 'Show the sessions of every directory',
      },
      iconic('expand-all', 'Expand all'),
    ),
  );

  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, icon('comment-discussion'), 'Sessions'),
      h('span', { class: 'grow' }),
      scanStatus,
      addButton,
      h('span', { class: 'scan-control' }, scanWhere.element, scanButton),
    ),
    consentBox,
    h('div', { class: 'library' }, filters, listBox),
    bar,
  );

  const setConsent = async (granted: boolean) => {
    const consent = await api.post<ConsentState>('/api/consent', { granted });
    ctx.state = { ...ctx.state, consent };
    renderConsent();
  };

  const scanned = (progress: ScanProgress) => {
    ctx.state = { ...ctx.state, scan: progress };
    renderScan();
  };

  async function scan(target: string | undefined) {
    try {
      if (!ctx.state.consent.granted) await setConsent(true);
      scanned(await api.post<ScanProgress>('/api/sessions/scan', target ? { target } : {}));
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  function renderConsent() {
    const consent = ctx.state.consent;
    scanButton.parentElement!.hidden = !consent.granted;
    if (!consent.granted) {
      consentBox.replaceChildren(
        h(
          'div',
          { class: 'banner' },
          'Automatic scanning is off. Add session files one by one, or ',
          h(
            'button',
            {
              class: 'link',
              title: 'Turn scanning on and look for sessions now',
              onclick: () => void scan(undefined),
            },
            'scan this computer',
          ),
          ' for agent sessions (read locally, nothing is uploaded), or ',
          h(
            'button',
            {
              class: 'link',
              title:
                'Copy the session logs of a host in your SSH configuration and convert them here',
              onclick: () => scanHost(ctx, scanned),
            },
            'an SSH host',
          ),
          '.',
        ),
      );
    } else consentBox.replaceChildren();
    renderList();
  }

  function renderScan() {
    const s = ctx.state.scan;
    const busy = scanBusy(s);
    scanButton.disabled = scanWhere.disabled = busy;
    scanStatus.classList.toggle('busy', busy);
    const on = s.target ? ` on ${s.target}` : '';
    if (s.state === 'copying')
      replace(
        scanStatus,
        h('span', { class: 'spinner' }),
        s.copy
          ? `Copying from ${s.target}: ${s.copy.files} of ${plural(s.copy.total, 'log')}`
          : `Listing the sessions on ${s.target}…`,
        s.copy &&
          h(
            'div',
            {
              class: 'progress',
              title: `${bytes(s.copy.bytes)} of ${bytes(s.copy.totalBytes)}`,
            },
            h('span', {
              style: `width:${s.copy.totalBytes ? Math.round((s.copy.bytes / s.copy.totalBytes) * 100) : 0}%`,
            }),
          ),
      );
    else if (s.state === 'discovering')
      scanStatus.replaceChildren(
        h('span', { class: 'spinner' }),
        `Looking for sessions${on}… ${s.found} found`,
      );
    else if (s.state === 'converting')
      scanStatus.replaceChildren(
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
    else if (s.state === 'done')
      scanStatus.replaceChildren(
        h(
          'span',
          { title: stamp(s.finishedAt) },
          `Scanned${s.target ? ' ' + s.target : ''} ${relative(s.finishedAt)} · ${plural(s.found, 'session')}${s.failed ? ` · ${s.failed} could not be read` : ''}`,
        ),
      );
    else if (s.state === 'failed')
      scanStatus.replaceChildren(
        h(
          'span',
          { class: 'warn', title: s.error ?? '' },
          `Scan${on} failed: ${s.error ?? 'unknown error'}`,
        ),
      );
    else scanStatus.replaceChildren();
  }

  function visible(): SessionEntry[] {
    return sessions.filter((s) => {
      if (filter.agent !== 'all' && s.format !== filter.agent) return false;
      if (
        filter.where === 'local'
          ? !!s.remote
          : filter.where !== 'all' && filter.where !== `ssh:${s.remote?.target}`
      )
        return false;
      if (!filter.subagents && s.parentSession) return false;
      if (filter.active && !isActive(s)) return false;
      if (filter.q) {
        const text =
          `${s.title ?? ''} ${s.request ?? ''} ${s.directory ?? ''} ${s.path} ${s.remote ? `${s.remote.target}:${s.remote.path}` : ''}`.toLowerCase();
        if (!text.includes(filter.q)) return false;
      }
      return true;
    });
  }

  function renderList() {
    const consent = ctx.state.consent;
    const list = visible();
    shown.textContent = loaded ? `${list.length} shown` : '';
    const library = listBox.parentElement!;
    library.hidden = !sessions.length && !consent.granted;
    if (!loaded) {
      listBox.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
      return;
    }
    if (!list.length) {
      listBox.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          sessions.length
            ? 'No sessions match the filters.'
            : scanBusy(ctx.state.scan)
              ? 'Looking for sessions…'
              : 'No sessions yet. Scan this computer or an SSH host, or add a session file.',
        ),
      );
      renderBar();
      return;
    }
    const page = list.slice(0, limit);
    const selectable = page.filter(startable);
    const all = h('input', {
      type: 'checkbox',
      'aria-label': 'Select all shown sessions',
      title: 'Select all shown sessions',
      onchange: () => {
        for (const s of selectable) {
          if (all.checked) selected.add(s.id);
          else selected.delete(s.id);
        }
        renderList();
      },
    });
    all.checked = selectable.length > 0 && selectable.every((s) => selected.has(s.id));
    all.indeterminate = !all.checked && selectable.some((s) => selected.has(s.id));
    replace(
      listBox,
      h(
        'table',
        { class: 'sessions' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { class: 'c-check' }, all),
            h('th', null, 'Session'),
            h('th', null, 'Agent'),
            h('th', null, 'Updated'),
            h('th', { class: 'num' }, 'Actions'),
            h('th', { class: 'num' }, 'Size'),
            h('th', null, ''),
          ),
        ),
        groups(page).map(([key, items]) => {
          // A search shows its matches even in folded directories.
          const folded = collapsed.has(key) && !filter.q;
          return h(
            'tbody',
            { class: `dir-group${folded ? ' folded' : ''}` },
            groupRow(key, items, folded),
            !folded && items.map(row),
          );
        }),
      ),
      list.length > limit &&
        h(
          'button',
          {
            class: 'button quiet more',
            title: 'List more sessions',
            onclick: () => {
              limit += PAGE;
              renderList();
            },
          },
          `Show ${Math.min(PAGE, list.length - limit)} more of ${list.length - limit}`,
        ),
    );
    renderBar();
    // The list renders again for every converted session, so the guide waits for the scan.
    if (!scanBusy(ctx.state.scan)) offerTour(ctx, 'sessions', tourSteps);
  }

  const first = (selector: string) => listBox.querySelector(`tbody:not(.folded) ${selector}`);
  const tourSteps = (): TourStep[] => [
    {
      target: () => listBox.querySelector('[data-tour="analyze"]'),
      title: 'Analyze a session',
      text: 'The play button starts an analysis: an agent reads the session and builds its goal tree. You choose the agents and models first, and nothing runs until you confirm. Once a session has an analysis, View opens it and this button turns into Re-analyze.',
    },
    {
      target: () => first('tr:not(.group-row) .c-check input:not(:disabled)')?.closest('td'),
      title: 'Analyze several at once',
      text: 'Tick sessions, or a whole directory, and a bar at the bottom analyzes them together and sets how many run at a time.',
    },
    {
      target: () => first('tr.openable .title'),
      title: 'What a session contains',
      text: 'Click a session to see the actions it converts to and everything you can do with it.',
    },
    {
      target: () => filters,
      title: 'Find a session',
      text: 'Search titles, projects and files, filter by agent, show only sessions written to in the last 10 minutes, or include the ones subagents started. Sessions are grouped by working directory; fold the ones you do not need.',
    },
    {
      target: () => scanButton.parentElement,
      title: 'Rescan',
      text: 'Look again for new or grown sessions, on this computer or on an SSH host you pick. Scanning calls no model.',
    },
    {
      target: () => addButton,
      title: 'Add session',
      text: 'Add one session log by typing its path.',
    },
    {
      target: () => document.querySelector('nav.tabs [data-page="analyses"]'),
      title: 'Follow your analyses',
      text: 'Every analysis you start is listed under Analyses with its progress. Open one to watch its goal tree grow.',
    },
  ];

  /** Groups in list order, so the directory with the latest session comes first. */
  function groups(list: readonly SessionEntry[]): [string, SessionEntry[]][] {
    const map = new Map<string, SessionEntry[]>();
    for (const s of list)
      (map.get(groupKey(s)) ?? map.set(groupKey(s), []).get(groupKey(s))!).push(s);
    return [...map];
  }

  function groupRow(key: string, items: readonly SessionEntry[], folded: boolean): HTMLElement {
    const directory = items[0]?.directory;
    const host = items[0]?.remote?.target;
    const selectable = items.filter(startable);
    const check = h('input', {
      type: 'checkbox',
      'aria-label': 'Select the sessions of this directory',
      title: 'Select the sessions of this directory',
      disabled: !selectable.length,
      onchange: () => {
        for (const s of selectable) {
          if (check.checked) selected.add(s.id);
          else selected.delete(s.id);
        }
        renderList();
      },
    });
    check.checked = selectable.length > 0 && selectable.every((s) => selected.has(s.id));
    check.indeterminate = !check.checked && selectable.some((s) => selected.has(s.id));
    const live = items.filter(isActive).length;
    const toggle = () => {
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      saveCollapsed();
      renderList();
    };
    return h(
      'tr',
      { class: 'group-row' },
      h('td', { class: 'c-check' }, check),
      h(
        'td',
        { colspan: '6' },
        h(
          'button',
          {
            type: 'button',
            class: 'group-toggle',
            'aria-expanded': String(!folded),
            title: folded ? 'Show these sessions' : 'Fold these sessions',
            onclick: toggle,
          },
          icon(folded ? 'chevron-right' : 'chevron-down'),
          icon(folded ? 'folder' : 'folder-opened'),
          h('b', null, directory ? basename(directory) : 'No working directory'),
          host && hostChip(host, `Sessions copied from ${host} over SSH`),
          directory &&
            h(
              'span',
              { class: 'dir-path', title: host ? `${host}:${directory}` : directory },
              directory,
            ),
          h('span', { class: 'muted small' }, plural(items.length, 'session')),
          live > 0 &&
            h(
              'span',
              { class: 'muted small', title: 'Written to in the last 10 minutes' },
              h('span', { class: 'live-dot' }),
              `${live} active`,
            ),
        ),
      ),
    );
  }

  function row(s: SessionEntry): HTMLElement {
    const reason = blocked(s);
    const live = isActive(s);
    const own = runs.get(s.id) ?? [];
    const running = busy(s);
    const latest = own.at(-1);
    const latestId = latest?.id ?? s.analyses[0];
    const count = Math.max(own.length, s.analyses.length);
    const next =
      latest &&
      !running &&
      continueButton(latest, () =>
        api
          .post(`/api/analyses/${encodeURIComponent(latest.id)}/resume`)
          .catch((error: Error) => toast(error.message, 'error')),
      );
    const check = h('input', {
      type: 'checkbox',
      'aria-label': 'Select session',
      disabled: !!reason || !!running,
      title: reason ?? (running ? 'Already being analyzed' : 'Select for analysis'),
      onchange: () => {
        if (check.checked) selected.add(s.id);
        else selected.delete(s.id);
        renderList();
      },
    });
    check.checked = selected.has(s.id);
    const analyze =
      !reason && !running
        ? {
            again: count > 0,
            start: (done: () => void) =>
              startAnalyses(ctx, [s], false, {
                ...startOptions,
                started: () => {
                  selected.delete(s.id);
                  done();
                },
              }),
          }
        : undefined;
    const view: ViewOption | undefined = running
      ? {
          href: `#/analysis/${encodeURIComponent(running.id)}`,
          title: 'Open the analysis in progress',
          running: STATE_LABEL[running.state],
        }
      : latestId
        ? {
            href: `#/analysis/${encodeURIComponent(latestId)}`,
            title: latest
              ? `Latest analysis · ${STATE_LABEL[latest.state]} · ${stamp(latest.createdAt)}`
              : 'Latest analysis',
          }
        : undefined;
    const openActions = s.conversion && (() => showSessionActions(s, { analyze, view }));
    return h(
      'tr',
      {
        class: `${live ? 'active' : ''}${reason ? ' blocked' : ''}${selected.has(s.id) ? ' selected' : ''}${openActions ? ' openable' : ''}`,
        onclick:
          openActions &&
          ((event: Event) => {
            const target = event.target as Element;
            // The checkbox, the buttons and a text selection keep their own meaning.
            if (target.closest('a, button, input, select, label, summary, .c-check, .c-actions'))
              return;
            if (getSelection()?.isCollapsed === false) return;
            openActions();
          }),
      },
      h('td', { class: 'c-check' }, check),
      h(
        'td',
        { class: 'c-main' },
        h(
          'div',
          {
            class: 'title',
            title: s.request ? `${s.title}\n\nFirst request: ${s.request}` : (s.title ?? ''),
            ...(openActions
              ? {
                  role: 'button',
                  tabindex: '0',
                  'aria-label': `Read the actions of ${s.title ?? 'this session'}`,
                  onkeydown: (event: Event) => {
                    const key = (event as KeyboardEvent).key;
                    if (key !== 'Enter' && key !== ' ') return;
                    event.preventDefault();
                    openActions();
                  },
                }
              : {}),
          },
          icon(s.parentSession ? 'robot' : 'comment-discussion'),
          s.title ?? h('span', { class: 'muted' }, 'Untitled session'),
        ),
        h(
          'div',
          { class: 'sub' },
          s.remote
            ? h(
                'span',
                {
                  class: 'path',
                  title: `${s.remote.target}:${s.remote.path}\nCopied to ${s.path}`,
                },
                basename(s.remote.path),
              )
            : h('span', { class: 'path', title: s.path }, basename(s.path)),
          s.parentSession && h('span', { class: 'chip' }, 'subagent'),
          s.origin === 'import' && h('span', { class: 'chip' }, 'added'),
        ),
        reason && s.error && errorBlock(s.error),
      ),
      h(
        'td',
        { class: 'c-agent' },
        h(
          'span',
          {
            class: 'agent-mark',
            role: 'img',
            title: AGENT_NAMES[s.format],
            'aria-label': AGENT_NAMES[s.format],
          },
          logo(FORMAT_LOGOS[s.format]),
        ),
      ),
      h(
        'td',
        { class: 'c-time', title: stamp(s.updatedAt) },
        live && h('span', { class: 'live-dot', title: 'Written to in the last 10 minutes' }),
        relative(s.updatedAt),
      ),
      h(
        'td',
        {
          class: 'num',
          title: s.conversion
            ? `${plural(s.conversion.userMessages, 'user message')}, ${plural(s.conversion.events, 'event')}`
            : '',
        },
        s.conversion ? s.conversion.actions.toLocaleString() : '–',
      ),
      h('td', { class: 'num muted' }, bytes(s.sizeBytes)),
      h(
        'td',
        { class: 'c-actions' },
        view &&
          (view.running
            ? h(
                'a',
                { class: 'button small running', href: view.href, title: view.title },
                h('span', { class: 'pulse' }),
                view.running,
              )
            : h(
                'a',
                { class: 'button small soft iconic', href: view.href, title: view.title },
                iconic('search', 'View'),
              )),
        next,
        latestId && followButton(s, () => void load()),
        count > 1 &&
          h(
            'a',
            {
              class: 'button small iconic',
              href: sessionRunsHref(s.id),
              title: 'All analyses of this session',
            },
            icon('history'),
            h('span', { class: 'n', 'aria-hidden': 'true' }, count),
            h('span', { class: 'label' }, `${count} runs`),
          ),
        !reason &&
          !running &&
          h(
            'button',
            {
              class: count ? 'button small iconic' : 'button small soft iconic',
              'data-tour': 'analyze',
              onclick: () => confirmStart([s], false),
              title: count
                ? 'Start another analysis from the beginning; earlier ones are kept'
                : 'Build the goal tree of this session',
            },
            count ? iconic('debug-restart', 'Re-analyze') : iconic('play', 'Analyze'),
          ),
        !reason && !running && live && watchButton(ctx, s, latest, startOptions),
      ),
    );
  }

  function renderBar() {
    const chosen = sessions.filter((s) => selected.has(s.id) && startable(s));
    bar.hidden = !chosen.length;
    if (!chosen.length) {
      parallel = undefined;
      return;
    }
    const t = tokens(chosen);
    const atOnce = parallel ?? concurrency.saved;
    const several =
      chosen.length > 1 &&
      h(
        'label',
        {
          class: 'bar-field',
          title: `How many of these analyses run at the same time; the others wait their turn. Settings › General sets the default, ${concurrency.saved}.`,
        },
        'Run',
        h(
          'select',
          {
            'aria-label': 'Analyses run at once',
            onchange: (event: Event) => {
              parallel = Number((event.target as HTMLSelectElement).value);
            },
          },
          Array.from({ length: Math.max(concurrency.max, atOnce) }, (_, i) =>
            h('option', { value: String(i + 1), selected: i + 1 === atOnce }, String(i + 1)),
          ),
        ),
        'at a time',
      );
    replace(
      bar,
      h('span', null, h('b', null, plural(chosen.length, 'session')), ' selected'),
      h(
        'span',
        { class: 'muted', title: 'Rough estimate for reference only' },
        `≈ ${compact(t.input)} input · ${compact(t.output)} output tokens`,
      ),
      h('span', { class: 'grow' }),
      several,
      h(
        'button',
        {
          class: 'button quiet',
          title: 'Unselect every session',
          onclick: () => {
            selected.clear();
            renderList();
          },
        },
        'Clear',
      ),
      h(
        'button',
        {
          class: 'button primary',
          title: 'Choose the agents and models, then build the goal tree of each selected session',
          onclick: () => confirmStart(chosen, false),
        },
        chosen.length === 1 ? 'Analyze' : `Analyze ${chosen.length} sessions`,
      ),
    );
  }

  function confirmStart(chosen: readonly SessionEntry[], live: boolean) {
    startAnalyses(ctx, chosen, live, {
      ...startOptions,
      ...(chosen.length > 1 && parallel ? { concurrency: parallel } : {}),
      started: () => {
        for (const s of chosen) selected.delete(s.id);
      },
    });
  }

  async function load() {
    try {
      const [list, analyses] = await Promise.all([
        api.get<SessionEntry[]>('/api/sessions'),
        api.get<AnalysisSummary[]>('/api/analyses'),
      ]);
      sessions = list;
      runs = runsBySession(analyses);
      loaded = true;
      renderLocations();
      for (const id of [...selected]) if (!sessions.some((s) => s.id === id)) selected.delete(id);
      renderList();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  /** A file the server cannot read keeps the defaults; Settings shows its problem. */
  async function loadConcurrency() {
    try {
      const view = await api.get<ConfigView>('/api/config');
      const { defaults, max } = view.options.concurrency;
      concurrency = { saved: view.concurrency.analyses ?? defaults.analyses, max: max.analyses };
      renderBar();
    } catch {
      // Starting still uses the server's number.
    }
  }

  let reload: ReturnType<typeof setTimeout> | undefined;
  const off = ctx.on((event) => {
    if (event.type === 'config') void loadConcurrency();
    else if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(() => void load(), 400);
    } else if (event.type === 'analyses') {
      runs = runsBySession(event.analyses);
      if (loaded) renderList();
    } else if (event.type === 'scan') {
      renderScan();
      if (loaded && sessions.length && !scanBusy(event.scan)) offerTour(ctx, 'sessions', tourSteps);
    } else if (event.type === 'state') {
      renderConsent();
      renderScan();
    }
  });
  const timer = setInterval(renderList, 60_000);
  renderConsent();
  renderScan();
  void load();
  void loadConcurrency();
  return () => {
    off();
    clearTimeout(reload);
    clearInterval(timer);
    stopTour('sessions');
  };
};
