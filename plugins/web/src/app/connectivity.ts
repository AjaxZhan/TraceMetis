import {
  type AgentChoices,
  type AgentTestEntry,
  type AgentTestResult,
} from '../shared/protocol.js';
import { STAGES, clientName, stageName, stageShort } from './agents.js';
import { api } from './api.js';
import { compact, h, modal, replace } from './dom.js';
import { t, tp } from './i18n.js';

/** The agents and models a test of `agents`, else of the saved settings, would ask; no model is called. */
export const planAgentTest = (agents?: AgentChoices) =>
  api.post<AgentTestResult>('/api/agents/test', { ...(agents ? { agents } : {}), dryRun: true });

/** Sends each of them a short message and returns how each answered. */
export const runAgentTest = (agents?: AgentChoices) =>
  api.post<AgentTestResult>('/api/agents/test', agents ? { agents } : {});

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

function state(e: AgentTestEntry, running: boolean): HTMLElement {
  const o = e.outcome;
  if (!o)
    return h(
      'span',
      { class: 'agent-test-state' },
      running ? [h('span', { class: 'spinner' }), t('shell.test.asking')] : t('shell.test.notYet'),
    );
  return h(
    'span',
    { class: `agent-test-state ${o.ok ? 'ok' : 'down'}` },
    h('span', { class: `light ${o.ok ? 'ok' : 'down'}` }),
    o.ok ? t('shell.test.answeredIn', { time: seconds(o.elapsedMs) }) : t('shell.test.noAnswer'),
  );
}

/** One row per agent and model: the stages that run on it and, once asked, how it answered. */
export function agentTestList(entries: readonly AgentTestEntry[], running = false): HTMLElement {
  return h(
    'ul',
    { class: 'agent-tests' },
    entries.map((e) => {
      const o = e.outcome;
      const tokens =
        o?.inputTokens !== undefined && o.outputTokens !== undefined
          ? t('shell.test.tokens', {
              input: compact(o.inputTokens),
              output: compact(o.outputTokens),
            })
          : '';
      return h(
        'li',
        { class: 'agent-test' },
        h(
          'div',
          { class: 'agent-test-head' },
          h(
            'span',
            { class: 'agent-test-name' },
            h('b', null, `${clientName(e.client)} · ${e.model ?? t('shell.agents.defaultModel')}`),
            e.provider
              ? h('span', { class: 'muted' }, t('shell.test.via', { provider: e.provider }))
              : h('span', { class: 'muted' }, t('shell.test.ownLogin')),
          ),
          state(e, running),
        ),
        h(
          'div',
          {
            class: 'agent-test-stages',
            title: e.stages.map(stageName).join(t('shell.listSeparator')),
          },
          e.stages.length === STAGES.length
            ? t('shell.agents.allStages')
            : e.stages.map(stageShort).join(t('shell.listSeparator')),
        ),
        o?.ok &&
          h(
            'div',
            { class: 'agent-test-reply' },
            t('shell.test.replied', { reply: o.reply }),
            o.reportedModel && t('shell.test.reportedModel', { model: o.reportedModel }),
            tokens && ` · ${tokens}`,
          ),
        o &&
          !o.ok &&
          h('div', { class: 'agent-test-error' }, o.error ?? t('shell.test.callFailed')),
      );
    }),
  );
}

/** `2 of 3 answered`, as a note that is good news only when every one answered. */
export function agentTestSummary(entries: readonly AgentTestEntry[]): HTMLElement {
  const answered = entries.filter((e) => e.outcome?.ok).length;
  const all = answered === entries.length;
  return h(
    'p',
    { class: `agent-test-summary ${all ? 'ok' : 'down'}` },
    all
      ? entries.length === 1
        ? t('shell.test.oneAnswered')
        : t('shell.test.allAnswered', { n: entries.length })
      : tp('shell.test.someAnsweredOne', 'shell.test.someAnswered', entries.length, { answered }),
  );
}

/**
 * The home page's test of the saved settings: it lists the distinct agents and models first,
 * and asks them only once confirmed.
 */
export function availabilityTest() {
  const list = h(
    'div',
    { class: 'agent-test-list' },
    h('p', { class: 'muted' }, t('shell.loading')),
  );
  const outcome = h('div');
  const run = h(
    'button',
    {
      class: 'button primary',
      disabled: true,
      title: t('shell.test.runTitle'),
    },
    t('shell.test.run'),
  );
  const cancel = h(
    'button',
    { class: 'button quiet', title: t('shell.test.cancelTitle') },
    t('shell.cancel'),
  );
  let entries: readonly AgentTestEntry[] = [];
  const dialog = modal(
    h(
      'div',
      { class: 'agent-test-body' },
      h('p', { class: 'scope-intro' }, t('shell.test.intro')),
      h('h3', { class: 'agent-test-heading' }, t('shell.test.heading')),
      list,
      outcome,
      h('div', { class: 'modal-actions' }, cancel, run),
    ),
    { title: t('shell.test.title') },
  );
  cancel.addEventListener('click', () => dialog.close());
  void planAgentTest().then(
    (result) => {
      entries = result.entries;
      replace(list, agentTestList(entries));
      run.disabled = !entries.length;
    },
    (error: Error) => replace(list, h('p', { class: 'warn' }, error.message)),
  );
  run.addEventListener('click', () => {
    run.disabled = true;
    replace(run, h('span', { class: 'spinner' }), t('shell.test.testing'));
    replace(list, agentTestList(entries, true));
    outcome.replaceChildren();
    void runAgentTest()
      .then(
        (result) => {
          entries = result.entries;
          replace(list, agentTestList(entries));
          replace(outcome, agentTestSummary(entries));
        },
        (error: Error) => {
          replace(list, agentTestList(entries));
          replace(outcome, h('p', { class: 'warn' }, error.message));
        },
      )
      .finally(() => {
        run.disabled = false;
        replace(run, t('shell.test.runAgain'));
        cancel.textContent = t('common.close');
        cancel.title = t('shell.test.closeTitle');
      });
  });
}
