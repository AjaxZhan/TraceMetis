import type { CleanUpRequest, CleanUpResult } from '../../shared/protocol.js';
import { api } from '../api.js';
import { bytes, h, modal, plural, replace, toast } from '../dom.js';

type Choice = 'cache' | 'mirrors' | 'analyses';

const CHOICES: readonly {
  readonly id: Choice;
  readonly label: string;
  readonly help: string;
  readonly checked: boolean;
}[] = [
  {
    id: 'cache',
    label: 'Session cache',
    help: 'The converted actions of these sessions. They stay listed; opening one converts its log again.',
    checked: true,
  },
  {
    id: 'mirrors',
    label: 'Copies of SSH hosts’ logs',
    help: 'The logs copied here from SSH hosts. Their sessions leave the list until a scan of the host reaches back that far again.',
    checked: true,
  },
  {
    id: 'analyses',
    label: 'Analyses',
    help: 'Every analysis of these sessions, finished, stopped or failed. Running analyses are kept.',
    checked: false,
  },
];

const total = (r: CleanUpResult) => r.cacheBytes + r.mirrorBytes + r.analysisBytes;

/**
 * Frees disk space taken by sessions whose logs were last written more than some days ago:
 * their cached actions, the copies of SSH hosts' logs and their analyses, as chosen. Shows what
 * would go before anything does.
 */
export function openCleanUp(days: number) {
  let busy = false;
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const daysInput = h('input', {
    type: 'text',
    class: 'count-input',
    inputmode: 'numeric',
    value: String(days),
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Days since a session’s log was last written',
    oninput: () => changed(),
  });
  const boxes = Object.fromEntries(
    CHOICES.map((c) => [
      c.id,
      h('input', { type: 'checkbox', checked: c.checked, onchange: () => changed() }),
    ]),
  ) as Record<Choice, HTMLInputElement>;
  const sizes = Object.fromEntries(
    CHOICES.map((c) => [c.id, h('span', { class: 'clean-size muted' })]),
  ) as Record<Choice, HTMLElement>;
  const summary = h('p', { class: 'clean-summary muted', 'aria-live': 'polite' });
  const run = h('button', { class: 'button danger', onclick: () => void submit() }, 'Clean up');

  const request = (): CleanUpRequest | undefined => {
    const text = daysInput.value.trim();
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return undefined;
    return {
      days: Number(text),
      cache: boxes.cache.checked,
      mirrors: boxes.mirrors.checked,
      analyses: boxes.analyses.checked,
    };
  };
  const chosen = (r: CleanUpRequest) => r.cache || r.mirrors || r.analyses;

  function changed() {
    clearTimeout(timer);
    const r = request();
    run.disabled = true;
    for (const c of CHOICES) sizes[c.id].textContent = '';
    if (!r) {
      summary.textContent = 'Enter a whole number of days.';
      return;
    }
    summary.textContent = 'Measuring…';
    timer = setTimeout(() => void measure(r), 250);
  }

  async function measure(r: CleanUpRequest) {
    const ticket = ++asked;
    try {
      const result = await api.post<CleanUpResult>('/api/sessions/clean', { ...r, dryRun: true });
      if (ticket !== asked || busy) return;
      show(r, result);
    } catch (error) {
      if (ticket === asked) summary.textContent = (error as Error).message;
    }
  }

  function show(r: CleanUpRequest, result: CleanUpResult) {
    sizes.cache.textContent = r.cache ? bytes(result.cacheBytes) : '';
    sizes.mirrors.textContent = r.mirrors
      ? `${plural(result.mirrors, 'session')}, ${bytes(result.mirrorBytes)}`
      : '';
    sizes.analyses.textContent = r.analyses
      ? `${plural(result.analyses, 'analysis', 'analyses')}, ${bytes(result.analysisBytes)}` +
        (result.running ? ` · ${result.running} running kept` : '')
      : '';
    const older = `${plural(result.sessions, 'session')} ${result.sessions === 1 ? 'was' : 'were'} last written more than ${plural(r.days, 'day')} ago.`;
    replace(
      summary,
      older,
      ' ',
      chosen(r)
        ? h('b', null, `About ${bytes(total(result))} can be freed.`)
        : 'Choose what to remove.',
    );
    run.disabled = !chosen(r) || (!total(result) && !result.mirrors && !result.analyses);
  }

  async function submit() {
    const r = request();
    if (!r || !chosen(r) || busy) return;
    busy = true;
    run.disabled = true;
    run.textContent = 'Cleaning up…';
    try {
      const result = await api.post<CleanUpResult>('/api/sessions/clean', r);
      dialog.close();
      const parts = [
        r.cache && result.cacheBytes && `cache ${bytes(result.cacheBytes)}`,
        r.mirrors && result.mirrors && `${plural(result.mirrors, 'host log')} copy removed`,
        r.analyses && result.analyses && plural(result.analyses, 'analysis', 'analyses'),
      ].filter(Boolean);
      toast(
        `Freed ${bytes(total(result))}${parts.length ? ` (${parts.join(', ')})` : ''}` +
          (result.running
            ? `; ${plural(result.running, 'running analysis', 'running analyses')} kept`
            : ''),
      );
    } catch (error) {
      toast((error as Error).message, 'error');
      busy = false;
      run.textContent = 'Clean up';
      changed();
    }
  }

  const dialog = modal(
    h(
      'div',
      { class: 'clean-up' },
      h('label', { class: 'clean-days' }, 'Sessions last written more than', daysInput, 'days ago'),
      h(
        'div',
        { class: 'clean-choices' },
        CHOICES.map((c) =>
          h(
            'label',
            { class: 'check clean-choice' },
            boxes[c.id],
            h('span', null, h('b', null, c.label), h('span', { class: 'muted' }, c.help)),
            sizes[c.id],
          ),
        ),
      ),
      summary,
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'button quiet', onclick: () => dialog.close() }, 'Cancel'),
        run,
      ),
    ),
    {
      title: 'Clean up',
      subtitle: 'Free disk space taken by old sessions',
      canClose: () => !busy,
    },
  );
  changed();
}
