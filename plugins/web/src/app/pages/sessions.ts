import {
  AGENT_FORMATS,
  AGENT_NAMES,
  estimateTokens,
  type AgentFormat,
  type AnalysisSummary,
  type ConfigView,
  type ConsentState,
  type ScanProgress,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { bytes, compact, h, modal, plural, relative, replace, stamp, toast } from '../dom.js';
import { agentPicker, prefilled } from './agent-picker.js';
import { STATE_LABEL, active, continueButton, runsBySession, sessionRunsHref } from './common.js';

const ACTIVE_MS = 10 * 60 * 1000;
const PAGE = 200;

const isActive = (s: SessionEntry) =>
  !!s.updatedAt && Date.now() - Date.parse(s.updatedAt) < ACTIVE_MS;

function blocked(s: SessionEntry): string | undefined {
  if (s.error) return s.error;
  if (!s.conversion) return 'Not converted yet';
  if (s.conversion.sessions > 1) return 'The file contains several sessions';
  if (!s.conversion.actions) return 'The session has no actions';
  return undefined;
}

const basename = (path: string | undefined) => path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '';

const COLLAPSED_KEY = 'tracemetis.sessions.collapsed';
/** Sessions are grouped by the working directory the agent ran in. */
const groupKey = (s: SessionEntry) => s.directory ?? '';

function tokens(list: readonly SessionEntry[]) {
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

export const sessionsPage: Page = (container, ctx) => {
  let sessions: readonly SessionEntry[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  /** The analysis running or queued for a session; a second one is not started. */
  const busy = (s: SessionEntry) => runs.get(s.id)?.find(active);
  const startable = (s: SessionEntry) => !blocked(s) && !busy(s);
  let loaded = false;
  let limit = PAGE;
  const selected = new Set<string>();
  const filter = { q: '', agent: 'all' as 'all' | AgentFormat, subagents: false, active: false };

  const count = h('span', { class: 'count' });
  const scanStatus = h('div', { class: 'scan-status' });
  const scanButton = h(
    'button',
    {
      class: 'button',
      title:
        'Look again for Claude Code, Codex and Cursor sessions on this computer and convert new or grown logs; no model is called',
      onclick: () => void scan(),
    },
    'Rescan',
  );
  const consentBox = h('div');
  const listBox = h('div', { class: 'session-list' });
  const bar = h('div', { class: 'selection-bar', hidden: true });

  const path = h('input', {
    type: 'text',
    class: 'grow-input',
    placeholder: '/path/to/session.jsonl',
    'aria-label': 'Session file path',
    spellcheck: 'false',
  });
  const format = h(
    'select',
    { 'aria-label': 'Session format' },
    h('option', { value: '' }, 'Detect agent'),
    AGENT_FORMATS.map((f) => h('option', { value: f }, AGENT_NAMES[f])),
  );
  const importButton = h(
    'button',
    {
      class: 'button',
      type: 'submit',
      title: 'Add the session log at this path and convert it; no model is called',
    },
    'Add session',
  );
  const importForm = h(
    'form',
    {
      class: 'import',
      onsubmit: (event: Event) => {
        event.preventDefault();
        void importFile();
      },
    },
    h('label', { class: 'import-label' }, 'Add one session file'),
    h('div', { class: 'import-row' }, path, format, importButton),
    h(
      'p',
      { class: 'muted small' },
      'Converts only this file and adds it to the list. Claude Code keeps sessions in ~/.claude/projects/<project>/<id>.jsonl; Codex in ~/.codex/sessions/<date>/rollout-<id>.jsonl; Cursor in ~/.cursor/projects/<workspace>/agent-transcripts/<id>/<id>.jsonl.',
    ),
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
    toggle('Active now', 'active', 'Sessions written to in the last 10 minutes'),
    toggle('Subagent sessions', 'subagents', 'Include sessions that another agent started'),
    h('span', { class: 'grow' }),
    shown,
    h(
      'button',
      { class: 'button small quiet', onclick: () => foldAll(true), title: 'Fold every directory' },
      'Collapse all',
    ),
    h(
      'button',
      {
        class: 'button small quiet',
        onclick: () => foldAll(false),
        title: 'Show the sessions of every directory',
      },
      'Expand all',
    ),
  );

  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, 'Sessions'),
      count,
      h('span', { class: 'grow' }),
      scanStatus,
      scanButton,
    ),
    consentBox,
    h('div', { class: 'library' }, filters, listBox),
    importForm,
    bar,
  );

  const setConsent = async (granted: boolean) => {
    const consent = await api.post<ConsentState>('/api/consent', { granted });
    ctx.state = { ...ctx.state, consent };
    renderConsent();
  };

  async function scan() {
    try {
      if (!ctx.state.consent.granted) await setConsent(true);
      const progress = await api.post<ScanProgress>('/api/sessions/scan');
      ctx.state = { ...ctx.state, scan: progress };
      renderScan();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  async function importFile() {
    const file = path.value.trim();
    if (!file) {
      path.focus();
      return;
    }
    importButton.disabled = true;
    importButton.textContent = 'Converting…';
    try {
      const entry = await api.post<SessionEntry>('/api/sessions/import', {
        path: file,
        ...(format.value ? { format: format.value } : {}),
      });
      path.value = '';
      toast(`Added “${entry.title ?? basename(entry.path)}”`);
      await load();
      selected.add(entry.id);
      renderList();
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      importButton.disabled = false;
      importButton.textContent = 'Add session';
    }
  }

  function renderConsent() {
    const consent = ctx.state.consent;
    scanButton.hidden = !consent.granted;
    if (!consent.decided) {
      consentBox.replaceChildren(
        h(
          'section',
          { class: 'consent' },
          h('h2', null, 'Find your agent sessions'),
          h(
            'p',
            { class: 'lead' },
            'TraceMetis can look for Claude Code and Codex sessions on this computer and convert them so you can analyze them.',
          ),
          h(
            'ul',
            { class: 'assurances' },
            h(
              'li',
              null,
              h('b', null, 'Local only. '),
              'The scan reads session files on this computer. Nothing is uploaded or sent anywhere.',
            ),
            h(
              'li',
              null,
              h('b', null, 'What is read. '),
              'Session logs in these folders, and nothing else:',
              h(
                'ul',
                { class: 'roots' },
                ...Object.entries(ctx.state.scanRoots).map(([format, roots]) =>
                  h(
                    'li',
                    null,
                    `${AGENT_NAMES[format as AgentFormat]}: `,
                    ...(roots ?? []).flatMap((root, i) => [
                      ...(i ? [', '] : []),
                      h('code', null, root),
                    ]),
                  ),
                ),
              ),
            ),
            h(
              'li',
              null,
              h('b', null, 'Where results go. '),
              `Converted sessions are stored in ${ctx.state.workDirectory}/sessions. You can delete that folder at any time.`,
            ),
            h(
              'li',
              null,
              h('b', null, 'No model calls. '),
              'Scanning never calls a model. Analysis starts only when you choose sessions and click Analyze.',
            ),
          ),
          h(
            'div',
            { class: 'buttons' },
            h(
              'button',
              {
                class: 'button primary',
                title:
                  'Find the agent sessions on this computer and convert them locally; nothing is uploaded and no model is called',
                onclick: () => void scan(),
              },
              'Scan my sessions',
            ),
            h(
              'button',
              {
                class: 'button quiet',
                title: 'Do not scan; you can still add session files by path',
                onclick: () =>
                  void setConsent(false).catch((e: Error) => toast(e.message, 'error')),
              },
              'Not now',
            ),
          ),
          h(
            'p',
            { class: 'muted small' },
            'You can also add a single session file below without scanning.',
          ),
        ),
      );
    } else if (!consent.granted) {
      consentBox.replaceChildren(
        h(
          'div',
          { class: 'banner' },
          'Automatic scanning is off. Add session files below, or ',
          h(
            'button',
            {
              class: 'link',
              title: 'Turn scanning on and look for sessions now',
              onclick: () => void scan(),
            },
            'scan this computer',
          ),
          ' for Claude Code and Codex sessions (read locally, nothing is uploaded).',
        ),
      );
    } else consentBox.replaceChildren();
    renderList();
  }

  function renderScan() {
    const s = ctx.state.scan;
    const busy = s.state === 'discovering' || s.state === 'converting';
    scanButton.disabled = busy;
    scanStatus.classList.toggle('busy', busy);
    if (s.state === 'discovering')
      scanStatus.replaceChildren(
        h('span', { class: 'spinner' }),
        `Looking for sessions… ${s.found} found`,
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
          `Scanned ${relative(s.finishedAt)} · ${plural(s.found, 'session')}${s.failed ? ` · ${s.failed} could not be read` : ''}`,
        ),
      );
    else if (s.state === 'failed')
      scanStatus.replaceChildren(
        h('span', { class: 'warn' }, `Scan failed: ${s.error ?? 'unknown error'}`),
      );
    else scanStatus.replaceChildren();
  }

  function visible(): SessionEntry[] {
    return sessions.filter((s) => {
      if (filter.agent !== 'all' && s.format !== filter.agent) return false;
      if (!filter.subagents && s.parentSession) return false;
      if (filter.active && !isActive(s)) return false;
      if (filter.q) {
        const text = `${s.title ?? ''} ${s.directory ?? ''} ${s.path}`.toLowerCase();
        if (!text.includes(filter.q)) return false;
      }
      return true;
    });
  }

  function renderList() {
    count.textContent = sessions.length ? String(sessions.length) : '';
    const consent = ctx.state.consent;
    const list = visible();
    shown.textContent = list.length === sessions.length ? '' : `${list.length} shown`;
    const library = listBox.parentElement!;
    library.hidden = !sessions.length && !consent.granted;
    if (!loaded) {
      listBox.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
      return;
    }
    if (!list.length) {
      const scanning =
        ctx.state.scan.state === 'discovering' || ctx.state.scan.state === 'converting';
      listBox.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          sessions.length
            ? 'No sessions match the filters.'
            : scanning
              ? 'Looking for sessions…'
              : 'No sessions yet. Scan this computer or add a session file below.',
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
  }

  /** Groups in list order, so the directory with the latest session comes first. */
  function groups(list: readonly SessionEntry[]): [string, SessionEntry[]][] {
    const map = new Map<string, SessionEntry[]>();
    for (const s of list)
      (map.get(groupKey(s)) ?? map.set(groupKey(s), []).get(groupKey(s))!).push(s);
    return [...map];
  }

  function groupRow(key: string, items: readonly SessionEntry[], folded: boolean): HTMLElement {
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
          h('span', { class: 'chevron' }, folded ? '▸' : '▾'),
          h('b', null, key ? basename(key) : 'No working directory'),
          key && h('span', { class: 'dir-path', title: key }, key),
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
    return h(
      'tr',
      {
        class: `${live ? 'active' : ''}${reason ? ' blocked' : ''}${selected.has(s.id) ? ' selected' : ''}`,
      },
      h('td', { class: 'c-check' }, check),
      h(
        'td',
        { class: 'c-main' },
        h(
          'div',
          { class: 'title', title: s.title ?? '' },
          s.title ?? h('span', { class: 'muted' }, 'Untitled session'),
        ),
        h(
          'div',
          { class: 'sub' },
          h('span', { class: 'path', title: s.path }, basename(s.path)),
          s.parentSession && h('span', { class: 'chip' }, 'subagent'),
          s.origin === 'import' && h('span', { class: 'chip' }, 'added'),
        ),
        reason && s.error && h('div', { class: 'row-error' }, s.error),
      ),
      h('td', null, h('span', { class: `chip agent ${s.format}` }, AGENT_NAMES[s.format])),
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
        running
          ? h(
              'a',
              {
                class: 'button small primary',
                href: `#/analysis/${encodeURIComponent(running.id)}`,
                title: 'Open the analysis in progress',
              },
              h('span', { class: 'pulse' }),
              STATE_LABEL[running.state],
            )
          : latestId &&
              h(
                'a',
                {
                  class: `button small${next ? '' : ' primary'}`,
                  href: `#/analysis/${encodeURIComponent(latestId)}`,
                  title: latest
                    ? `Latest analysis · ${STATE_LABEL[latest.state]} · ${stamp(latest.createdAt)}`
                    : 'Latest analysis',
                },
                'View',
              ),
        next,
        latestId &&
          h(
            'button',
            {
              class: `button small${s.follow ? ' following' : ''}`,
              'aria-pressed': String(!!s.follow),
              title: s.follow
                ? 'Following: new actions are added to the latest analysis by themselves, at once when 22 have gathered, otherwise once the log has been quiet for a minute. Click to stop following.'
                : 'Follow this session: whenever new actions appear, continue the latest analysis by itself instead of waiting for Continue.',
              onclick: () =>
                void api
                  .post(`/api/sessions/${encodeURIComponent(s.id)}/follow`, { follow: !s.follow })
                  .then(() => load())
                  .catch((error: Error) => toast(error.message, 'error')),
            },
            s.follow && h('span', { class: 'live-dot' }),
            s.follow ? 'Following' : 'Follow',
          ),
        count > 1 &&
          h(
            'a',
            {
              class: 'button small',
              href: sessionRunsHref(s.id),
              title: 'All analyses of this session',
            },
            `${count} runs`,
          ),
        !reason &&
          !running &&
          h(
            'button',
            {
              class: 'button small',
              onclick: () => confirmStart([s], false),
              title: count
                ? 'Start another analysis from the beginning; earlier ones are kept'
                : 'Build the goal tree of this session',
            },
            count ? 'Re-analyze' : 'Analyze',
          ),
        !reason &&
          !running &&
          live &&
          h(
            'button',
            {
              class: 'button small live',
              onclick: () => confirmStart([s], true),
              title: 'Build the tree while the agent keeps working',
            },
            'Watch live',
          ),
      ),
    );
  }

  function renderBar() {
    const chosen = sessions.filter((s) => selected.has(s.id) && startable(s));
    bar.hidden = !chosen.length;
    if (!chosen.length) return;
    const t = tokens(chosen);
    bar.replaceChildren(
      h('span', null, h('b', null, plural(chosen.length, 'session')), ' selected'),
      h(
        'span',
        { class: 'muted', title: 'Rough estimate for reference only' },
        `≈ ${compact(t.input)} input · ${compact(t.output)} output tokens`,
      ),
      h('span', { class: 'grow' }),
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
    const runCount = (s: SessionEntry) => Math.max(runs.get(s.id)?.length ?? 0, s.analyses.length);
    const again = chosen.filter((s) => runCount(s) > 0);
    const repeat = chosen.length === 1 && again.length === 1;
    const title = live
      ? 'Watch a running session'
      : repeat
        ? 'Re-analyze this session'
        : chosen.length === 1
          ? 'Analyze this session'
          : `Analyze ${chosen.length} sessions`;
    if (!again.length) {
      chooseAgents(chosen, live, title, repeat);
      return;
    }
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
              ? `This session was analyzed ${runCount(chosen[0]!) === 1 ? 'once' : `${runCount(chosen[0]!)} times`} before. `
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
      chooseAgents(chosen, live, title, repeat);
    });
  }

  /** Confirms the sessions with the agents and models to use, prefilled as Settings ask. */
  function chooseAgents(
    chosen: readonly SessionEntry[],
    live: boolean,
    title: string,
    repeat: boolean,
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
        for (const s of chosen) selected.delete(s.id);
        ctx.navigate(
          started.length === 1 ? `#/analysis/${encodeURIComponent(started[0]!.id)}` : '#/analyses',
        );
      } catch (error) {
        checked();
        toast((error as Error).message, 'error');
      }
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
      for (const id of [...selected]) if (!sessions.some((s) => s.id === id)) selected.delete(id);
      renderList();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  let reload: ReturnType<typeof setTimeout> | undefined;
  const off = ctx.on((event) => {
    if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(() => void load(), 400);
    } else if (event.type === 'analyses') {
      runs = runsBySession(event.analyses);
      if (loaded) renderList();
    } else if (event.type === 'scan') renderScan();
    else if (event.type === 'state') {
      renderConsent();
      renderScan();
    }
  });
  const timer = setInterval(renderList, 60_000);
  renderConsent();
  renderScan();
  void load();
  return () => {
    off();
    clearTimeout(reload);
    clearInterval(timer);
  };
};
