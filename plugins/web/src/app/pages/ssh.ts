import type { ConsentState, ScanProgress, SshTarget } from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { combo } from '../combo.js';
import { h, modal, toast } from '../dom.js';
import { icon } from '../icons.js';

/** The SSH host a scan reads, kept across visits so a rescan reads it again. */
const SCAN_TARGET_KEY = 'tracemetis.scan.target';

export function savedScanTarget(): string | undefined {
  try {
    return localStorage.getItem(SCAN_TARGET_KEY) || undefined;
  } catch {
    return undefined;
  }
}

export function saveScanTarget(target: string | undefined) {
  try {
    if (target) localStorage.setItem(SCAN_TARGET_KEY, target);
    else localStorage.removeItem(SCAN_TARGET_KEY);
  } catch {
    // Private windows may refuse storage; the choice holds for this visit.
  }
}

const address = (t: SshTarget) =>
  `${t.user ? t.user + '@' : ''}${t.hostname ?? t.name}${t.port ? ':' + t.port : ''}`;

const LOCAL = 'Local';

/** Where session logs are read, as a field that searches the hosts. */
export interface TargetPicker {
  readonly element: HTMLElement;
  /** The chosen SSH host; empty for this computer, or while no host is chosen. */
  readonly value: string;
  disabled: boolean;
  focus(): void;
}

/**
 * Chooses where session logs are read: this computer, then the hosts of the user's SSH
 * configuration once they are read. Typing narrows the hosts by their name and by
 * `user@hostname`, letters in order counting; text that names no host goes back to the choice.
 * `value` is chosen, and reported, when the configuration still names it.
 */
export function targetSelect(options: {
  readonly label: string;
  readonly value?: string | undefined;
  /** Leaves out this computer, for choosing a host only. */
  readonly hostsOnly?: boolean;
  readonly onchange?: (target: string | undefined) => void;
}): TargetPicker {
  const local = !options.hostsOnly;
  let chosen = '';
  let hosts: readonly SshTarget[] = [];
  let empty = 'Reading ~/.ssh/config…';
  const input = h('input', {
    type: 'text',
    class: 'target-select',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': options.label,
    title: options.label,
    value: local ? LOCAL : '',
    placeholder: local ? LOCAL : 'Reading ~/.ssh/config…',
  });
  /** The host the text names; empty for this computer; undefined when it names none. */
  const targetOf = (text: string): string | undefined =>
    local && text === LOCAL ? '' : hosts.some((t) => t.name === text) ? text : undefined;
  const commit = (target: string) => {
    input.value = target || (local ? LOCAL : '');
    if (target === chosen) return;
    chosen = target;
    options.onchange?.(target || undefined);
  };
  const choices = () => [
    ...(local
      ? [{ value: LOCAL, note: hosts.length ? 'this computer' : 'this computer; no SSH hosts' }]
      : []),
    ...hosts.map((t) => {
      const note = address(t);
      return note === t.name ? t.name : { value: t.name, note };
    }),
  ];
  const box = combo(input, choices(), {
    fuzzy: true,
    openOnClick: true,
    freeText: false,
    empty: () => empty,
    onPick: (text) => {
      const target = targetOf(text);
      if (target !== undefined) commit(target);
    },
  });
  box.element.classList.add('target-picker');
  input.addEventListener('focus', () => input.select());
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const target = targetOf(input.value.trim());
    if (target !== undefined) commit(target);
  });
  input.addEventListener('blur', () => commit(targetOf(input.value.trim()) ?? chosen));

  void api.get<SshTarget[]>('/api/ssh/targets').then(
    (targets) => {
      hosts = targets;
      empty = 'No hosts in ~/.ssh/config';
      if (!local)
        input.placeholder = targets.length
          ? `Search ${targets.length === 1 ? 'the host' : `${targets.length} hosts`} by name or user@hostname`
          : 'No hosts in ~/.ssh/config';
      box.update(choices());
      if (options.value && targets.some((t) => t.name === options.value)) commit(options.value);
    },
    (error: Error) => {
      empty = `The SSH configuration could not be read: ${error.message}`;
      if (!local) input.placeholder = 'SSH hosts unavailable';
      input.title = `${options.label}; the SSH configuration could not be read: ${error.message}`;
      box.update(choices());
    },
  );
  return {
    element: box.element,
    get value() {
      return chosen;
    },
    get disabled() {
      return input.disabled;
    },
    set disabled(value: boolean) {
      input.disabled = value;
    },
    focus: () => input.focus(),
  };
}

/** A host chip: the session was copied from there. */
export function hostChip(target: string, title = `Copied from ${target} over SSH`) {
  return h('span', { class: 'chip remote', title }, icon('server'), target);
}

/**
 * Picks a host of the user's SSH configuration and scans it: its logs are copied to this
 * computer and converted here. `started` runs with the scan's first progress.
 */
export function scanHost(ctx: AppContext, started: (progress: ScanProgress) => void) {
  const scan = h(
    'button',
    { type: 'submit', class: 'button primary', disabled: true },
    icon('scan-line'),
    'Scan',
  );
  const select = targetSelect({
    label: 'SSH host to scan',
    value: savedScanTarget(),
    hostsOnly: true,
    onchange: (target) => (scan.disabled = !target),
  });
  const dialog = modal(
    h(
      'form',
      {
        class: 'scan-host',
        onsubmit: (event: Event) => {
          event.preventDefault();
          void start();
        },
      },
      h(
        'p',
        null,
        'TraceMetis lists the Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi session folders on the host, copies new and grown logs to this computer and converts them here.',
      ),
      h('div', { class: 'scan-host-row' }, select.element, scan),
      h(
        'p',
        { class: 'muted small' },
        `It connects with your SSH configuration and without prompts, so the host must accept your key or SSH agent. Nothing on the host changes and no model is called. Copies are kept in ${ctx.state.workDirectory}/remote; a rescan of the host copies only what was added.`,
      ),
    ),
    { title: 'Scan an SSH host', className: 'scan-host-dialog' },
  );
  select.focus();

  async function start() {
    const target = select.value;
    if (!target) return;
    scan.disabled = select.disabled = true;
    try {
      if (!ctx.state.consent.granted) {
        const consent = await api.post<ConsentState>('/api/consent', { granted: true });
        ctx.state = { ...ctx.state, consent };
      }
      const progress = await api.post<ScanProgress>('/api/sessions/scan', { target });
      saveScanTarget(target);
      dialog.close();
      started(progress);
    } catch (error) {
      scan.disabled = select.disabled = false;
      toast((error as Error).message, 'error');
    }
  }
}
