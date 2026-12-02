import type { AnalysisState, AnalysisSummary, ServiceEvent } from '../shared/protocol.js';
import { h } from './dom.js';
import { t, type MessageKey } from './i18n.js';

const KEY = 'tracemetis.notify';

const ENDED: Partial<Record<AnalysisState, MessageKey>> = {
  complete: 'shell.notify.complete',
  stopped: 'shell.notify.stopped',
  failed: 'shell.notify.failed',
  cancelled: 'shell.notify.cancelled',
};

const supported = () => typeof Notification === 'function';

/** Analyses whose end should show a notification; kept across reloads and tabs. */
function wanted(): Set<string> {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return new Set(Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function save(ids: ReadonlySet<string>) {
  try {
    if (ids.size) localStorage.setItem(KEY, JSON.stringify([...ids]));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage can be refused, as in some private windows.
  }
}

/** A switch that asks for a notification when analysis `id` ends, or null without browser support. */
export function notifyToggle(id: string): HTMLElement | null {
  if (!supported()) return null;
  const denied = Notification.permission === 'denied';
  const box = h('input', {
    type: 'checkbox',
    role: 'switch',
    checked: !denied && Notification.permission === 'granted' && wanted().has(id),
    disabled: denied,
    onchange: () => void change(),
  });
  const label = h(
    'label',
    { class: 'switch', title: t(denied ? 'shell.notify.blocked' : 'shell.notify.allowed') },
    box,
    t('shell.notify.toggle'),
  );
  const change = async () => {
    const ids = wanted();
    if (box.checked) {
      const permission =
        Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
      if (permission !== 'granted') {
        box.checked = false;
        box.disabled = permission === 'denied';
        label.title = t(box.disabled ? 'shell.notify.blocked' : 'shell.notify.allowed');
        return;
      }
      ids.add(id);
    } else ids.delete(id);
    save(ids);
  };
  return label;
}

/** Shows the notifications asked for with `notifyToggle` as the analyses list changes. */
export function watchCompletions(
  on: (listener: (event: ServiceEvent) => void) => () => void,
  open: (summary: AnalysisSummary) => void,
): () => void {
  if (!supported()) return () => {};
  return on((event) => {
    if (event.type !== 'analyses') return;
    const ids = wanted();
    if (!ids.size) return;
    const listed = new Map(event.analyses.map((s) => [s.id, s]));
    for (const id of ids) {
      const s = listed.get(id);
      if (s && !ENDED[s.state]) continue;
      ids.delete(id);
      if (!s || Notification.permission !== 'granted') continue;
      // The tag keeps several open tabs from showing the same notification twice.
      const note = new Notification(t(ENDED[s.state]!), {
        body: s.title ?? s.id,
        tag: `tracemetis-${s.id}`,
      });
      note.onclick = () => {
        window.focus();
        open(s);
        note.close();
      };
    }
    save(ids);
  });
}
