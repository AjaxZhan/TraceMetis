import type { HealthEntry, HealthTarget } from '../shared/protocol.js';
import { api } from './api.js';
import { h, relative, toast, type Child } from './dom.js';

const AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

const STATE_TEXT: Readonly<Record<HealthEntry['state'], [agent: string, provider: string]>> = {
  ok: ['logged in', 'reachable'],
  down: ['not logged in', 'not reachable'],
  missing: ['not installed', 'not configured'],
  unknown: ['not checked yet', 'not checked yet'],
  checking: ['checking…', 'checking…'],
};

export const healthLabel = (e: HealthTarget) =>
  e.kind === 'agent' ? (AGENT_LABELS[e.id] ?? e.id) : e.id;

function title(e: HealthEntry): string {
  const state = STATE_TEXT[e.state][e.kind === 'agent' ? 0 : 1];
  const when = e.checkedAt
    ? `${e.source === 'call' ? 'Seen in an analysis' : 'Checked'} ${relative(e.checkedAt)}.`
    : '';
  return [
    `${healthLabel(e)}${e.kind === 'provider' ? ' (provider)' : ''}: ${state}.`,
    e.detail && e.state !== 'checking' ? e.detail + '.' : '',
    when,
    'Click to check again.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Rechecks one agent or provider; the result arrives as a `health` event. */
function recheck(target: HealthTarget) {
  void api
    .post('/api/health', { kind: target.kind, id: target.id })
    .catch((error: Error) => toast(error.message, 'error'));
}

/** Rechecks every agent and provider. */
export function recheckAll() {
  void api.post('/api/health', {}).catch((error: Error) => toast(error.message, 'error'));
}

export type Status = { readonly label: string; readonly light: string };

/**
 * One status for the header: connected once the service answers and an agent login or a
 * provider works; `No model access` while the service answers but nothing can call a model.
 * Without `entries`, as in the temporary viewer, only the service counts.
 */
export function overallStatus(
  connected: boolean,
  entries: readonly HealthEntry[] | undefined,
): Status {
  if (!connected) return { label: 'Disconnected', light: 'down' };
  if (!entries || entries.some((e) => e.state === 'ok')) return { label: 'Connected', light: 'ok' };
  if (!entries.length || entries.some((e) => e.state === 'checking'))
    return { label: 'Checking…', light: 'checking' };
  return { label: 'No model access', light: 'warn' };
}

/** The header status's tooltip: the service, then each agent login and provider. */
export function statusTooltip(
  connected: boolean,
  entries: readonly HealthEntry[] | undefined,
): Child[] {
  const row = (name: string, state: string, light: string) =>
    h(
      'div',
      { class: 'tip-row' },
      h('span', { class: 'tip-name' }, name),
      h('span', null, state),
      h('span', { class: `light ${light}` }),
    );
  const group = (kind: HealthEntry['kind'], heading: string) => {
    const of = (entries ?? []).filter((e) => e.kind === kind);
    return (
      of.length > 0 && [
        h('div', { class: 'tip-group' }, heading),
        ...of.map((e) =>
          row(healthLabel(e), STATE_TEXT[e.state][kind === 'agent' ? 0 : 1], e.state),
        ),
      ]
    );
  };
  const status = overallStatus(connected, entries);
  return [
    h('b', null, status.label),
    h(
      'div',
      { class: 'tip-rows' },
      row(
        'TraceMetis service',
        connected ? 'connected' : 'not reachable',
        connected ? 'ok' : 'down',
      ),
      connected && group('agent', 'Agent logins'),
      connected && group('provider', 'Providers'),
    ),
    h(
      'span',
      null,
      !connected
        ? 'The service may have stopped; run tracemetis serve again.'
        : !entries
          ? 'This viewer stops when its analysis ends.'
          : status.light === 'warn'
            ? 'Sign in to an agent or set up a provider in Settings. Click to check again.'
            : 'Click to check again.',
    ),
  ];
}

/** A labelled light per agent and provider; `kinds` limits which are shown. */
export function healthLights(
  entries: readonly HealthEntry[],
  kinds: readonly HealthEntry['kind'][] = ['agent', 'provider'],
): HTMLElement[] {
  return entries
    .filter((e) => kinds.includes(e.kind))
    .map((e) =>
      h(
        'button',
        {
          type: 'button',
          class: `health-item ${e.kind}`,
          title: title(e),
          onmouseenter: (event: Event) => ((event.currentTarget as HTMLElement).title = title(e)),
          onclick: () => recheck(e),
        },
        healthLabel(e),
        h('span', { class: `light ${e.state}` }),
      ),
    );
}
