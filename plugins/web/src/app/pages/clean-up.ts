import type { CleanUpRequest, CleanUpResult } from '../../shared/protocol.js';
import { api } from '../api.js';
import { bytes, h, modal, replace, toast } from '../dom.js';
import { num, t, tp, type MessageKey } from '../i18n.js';

type Choice = 'cache' | 'mirrors' | 'analyses';

const CHOICES: readonly {
  readonly id: Choice;
  readonly label: MessageKey;
  readonly help: MessageKey;
  readonly checked: boolean;
}[] = [
  { id: 'cache', label: 'shell.clean.cache', help: 'shell.clean.cacheHelp', checked: true },
  { id: 'mirrors', label: 'shell.clean.mirrors', help: 'shell.clean.mirrorsHelp', checked: true },
  {
    id: 'analyses',
    label: 'shell.clean.analyses',
    help: 'shell.clean.analysesHelp',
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
    'aria-label': t('shell.clean.daysLabel'),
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
  const run = h(
    'button',
    { class: 'button danger', onclick: () => void submit() },
    t('shell.clean.run'),
  );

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
      summary.textContent = t('shell.clean.wholeDays');
      return;
    }
    summary.textContent = t('shell.clean.measuring');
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
      ? t('shell.clean.mirrorsSize', {
          n: num(result.mirrors),
          size: bytes(result.mirrorBytes),
        })
      : '';
    sizes.analyses.textContent = r.analyses
      ? tp('shell.clean.analysesSizeOne', 'shell.clean.analysesSize', result.analyses, {
          size: bytes(result.analysisBytes),
        }) + (result.running ? t('shell.clean.runningKept', { n: num(result.running) }) : '')
      : '';
    const older = tp('shell.clean.olderOne', 'shell.clean.older', result.sessions, {
      days: r.days,
    });
    replace(
      summary,
      older,
      ' ',
      chosen(r)
        ? h('b', null, t('shell.clean.about', { size: bytes(total(result)) }))
        : t('shell.clean.choose'),
    );
    run.disabled = !chosen(r) || (!total(result) && !result.mirrors && !result.analyses);
  }

  async function submit() {
    const r = request();
    if (!r || !chosen(r) || busy) return;
    busy = true;
    run.disabled = true;
    run.textContent = t('shell.clean.busy');
    try {
      const result = await api.post<CleanUpResult>('/api/sessions/clean', r);
      dialog.close();
      const parts = [
        r.cache &&
          result.cacheBytes &&
          t('shell.clean.partCache', { size: bytes(result.cacheBytes) }),
        r.mirrors && result.mirrors && t('shell.clean.partMirrors', { n: num(result.mirrors) }),
        r.analyses &&
          result.analyses &&
          tp('shell.clean.partAnalysesOne', 'shell.clean.partAnalyses', result.analyses),
      ].filter(Boolean);
      toast(
        t('shell.clean.freed', { size: bytes(total(result)) }) +
          (parts.length
            ? t('shell.clean.freedParts', { parts: parts.join(t('shell.listSeparator')) })
            : '') +
          (result.running ? t('shell.clean.freedRunning', { n: num(result.running) }) : ''),
      );
    } catch (error) {
      toast((error as Error).message, 'error');
      busy = false;
      run.textContent = t('shell.clean.run');
      changed();
    }
  }

  const dialog = modal(
    h(
      'div',
      { class: 'clean-up' },
      h(
        'label',
        { class: 'clean-days' },
        t('shell.clean.daysBefore'),
        daysInput,
        t('shell.clean.daysAfter'),
      ),
      h(
        'div',
        { class: 'clean-choices' },
        CHOICES.map((c) =>
          h(
            'label',
            { class: 'check clean-choice' },
            boxes[c.id],
            h('span', null, h('b', null, t(c.label)), h('span', { class: 'muted' }, t(c.help))),
            sizes[c.id],
          ),
        ),
      ),
      summary,
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'button quiet', onclick: () => dialog.close() }, t('shell.cancel')),
        run,
      ),
    ),
    {
      title: t('shell.clean.run'),
      subtitle: t('shell.clean.subtitle'),
      canClose: () => !busy,
    },
  );
  changed();
}
