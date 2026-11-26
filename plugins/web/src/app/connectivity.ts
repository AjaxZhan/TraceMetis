import {
  STAGE_NAMES,
  type AgentChoices,
  type AgentTestEntry,
  type AgentTestResult,
} from '../shared/protocol.js';
import { SHORT, clientName } from './agents.js';
import { api } from './api.js';
import { compact, h, modal, plural, replace } from './dom.js';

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
      running ? [h('span', { class: 'spinner' }), 'Asking…'] : 'Not tested yet',
    );
  return h(
    'span',
    { class: `agent-test-state ${o.ok ? 'ok' : 'down'}` },
    h('span', { class: `light ${o.ok ? 'ok' : 'down'}` }),
    o.ok ? `Answered in ${seconds(o.elapsedMs)}` : 'No answer',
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
          ? `${compact(o.inputTokens)} input / ${compact(o.outputTokens)} output tokens`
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
            h('b', null, `${clientName(e.client)} · ${e.model ?? 'default model'}`),
            e.provider
              ? h('span', { class: 'muted' }, ` via ${e.provider}`)
              : h('span', { class: 'muted' }, ' with its own login'),
          ),
          state(e, running),
        ),
        h(
          'div',
          { class: 'agent-test-stages', title: e.stages.map((s) => STAGE_NAMES[s]).join(', ') },
          e.stages.length === Object.keys(STAGE_NAMES).length
            ? 'All stages'
            : e.stages.map((s) => SHORT[s]).join(', '),
        ),
        o?.ok &&
          h(
            'div',
            { class: 'agent-test-reply' },
            `Replied “${o.reply}”`,
            o.reportedModel && ` · reported model ${o.reportedModel}`,
            tokens && ` · ${tokens}`,
          ),
        o && !o.ok && h('div', { class: 'agent-test-error' }, o.error ?? 'The call failed.'),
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
        ? 'It answered: analyses can use it.'
        : `All ${entries.length} answered: analyses can use them.`
      : `${answered} of ${plural(entries.length, 'agent and model', 'agents and models')} answered. An analysis whose stages use one that did not would fail.`,
  );
}

/**
 * The home page's test of the saved settings: it lists the distinct agents and models first,
 * and asks them only once confirmed.
 */
export function availabilityTest() {
  const list = h('div', { class: 'agent-test-list' }, h('p', { class: 'muted' }, 'Loading…'));
  const outcome = h('div');
  const run = h(
    'button',
    {
      class: 'button primary',
      disabled: true,
      title: 'Send each agent and model above a short message now',
    },
    'Run test',
  );
  const cancel = h(
    'button',
    { class: 'button quiet', title: 'Close without sending anything' },
    'Cancel',
  );
  let entries: readonly AgentTestEntry[] = [];
  const dialog = modal(
    h(
      'div',
      { class: 'agent-test-body' },
      h(
        'p',
        { class: 'scope-intro' },
        'TraceMetis will send each agent and model chosen in your settings a short message, to check that it answers. This uses a very small number of tokens.',
      ),
      h('h3', { class: 'agent-test-heading' }, 'Agents and models to test'),
      list,
      outcome,
      h('div', { class: 'modal-actions' }, cancel, run),
    ),
    { title: 'Availability test' },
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
    replace(run, h('span', { class: 'spinner' }), 'Testing…');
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
        replace(run, 'Run again');
        cancel.textContent = 'Close';
        cancel.title = 'Close the test';
      });
  });
}
