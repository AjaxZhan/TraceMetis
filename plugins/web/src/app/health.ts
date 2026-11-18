import type { HealthEntry, HealthTarget } from '../shared/protocol.js';
import { api } from './api.js';
import { h, relative, toast } from './dom.js';

const AGENT_LABELS: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex' };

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
