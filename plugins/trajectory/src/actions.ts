import type { Action, JsonValue, SessionStage, TraceEvent } from '@tracemetis/core';
import { object, string } from './json.js';
import { plugin } from './plugin.js';

const aliases = new Map([
  ['mcp__terminal__run_in_terminal', 'Terminal'],
  ['mcp__terminal__read_terminal', 'ReadTerminal'],
  ['mcp__ccd_turn__update_plan', 'Plan'],
  ['TodoWrite', 'Plan'],
  ['update_plan', 'Plan'],
]);
const keepSeparate = new Set(['Plan', 'Write', 'apply_patch', 'file_change']);

interface Group {
  first: TraceEvent;
  kind: Action['kind'];
  ids: string[];
  labels: Set<string>;
  tool?: string;
  calls: number;
  errors: number;
}

function callLabel(input: JsonValue | undefined): string {
  if (typeof input === 'string') return input;
  if (!object(input)) return '';
  const label =
    string(input.description) ??
    string(input.file_path) ??
    string(input.notebook_path) ??
    string(input.command) ??
    string(input.cmd);
  if (label) return label;
  const items = input.items ?? input.todos ?? input.plan;
  if (Array.isArray(items))
    return items
      .filter(object)
      .map((item) => item.content ?? item.step)
      .filter(Boolean)
      .join(' / ');
  return JSON.stringify(input);
}

function sameScope(a: TraceEvent, b: TraceEvent) {
  return a.sessionId === b.sessionId && a.agentId === b.agentId && a.turnId === b.turnId;
}

/** Group in source order. A late result adds evidence to the call that produced it. */
export function groupActions(events: readonly TraceEvent[]): Action[] {
  const groups: Group[] = [];
  const pending = new Map<string, Group>();
  for (const event of events) {
    if (event.kind === 'unknown' || event.kind === 'reasoning') continue;
    const payload = object(event.payload) ? event.payload : {};
    const callKey = event.toolCallId
      ? JSON.stringify([event.sessionId, event.agentId, event.turnId, event.toolCallId])
      : undefined;
    const previousCall = callKey && event.kind === 'tool-result' ? pending.get(callKey) : undefined;
    if (previousCall) {
      previousCall.ids.push(event.id);
      if (payload.isError === true) previousCall.errors++;
      pending.delete(callKey!);
      continue;
    }
    const name = string(payload.name) ?? event.kind;
    const tool = aliases.get(name) ?? name;
    const last = groups.at(-1);
    let group: Group;
    if (
      event.kind === 'tool-call' &&
      last?.tool === tool &&
      !keepSeparate.has(tool) &&
      sameScope(last.first, event)
    ) {
      group = last;
    } else {
      const kind =
        event.kind === 'user-message'
          ? 'user'
          : event.kind === 'assistant-message'
            ? 'assistant'
            : event.kind === 'tool-call' || event.kind === 'tool-result'
              ? 'tool'
              : 'agent';
      group = {
        first: event,
        kind,
        ids: [],
        labels: new Set(),
        calls: 0,
        errors: 0,
        ...(event.kind === 'tool-call' ? { tool } : {}),
      };
      groups.push(group);
    }
    group.ids.push(event.id);
    if (event.kind === 'tool-call') {
      group.calls++;
      if (callKey) pending.set(callKey, group);
      const label = string(payload.label) ?? callLabel(payload.input);
      if (label) group.labels.add(label);
    } else if (event.kind === 'tool-result') {
      // Orphaned results remain inspectable even when the log omitted their call.
      group.labels.add(name + ' result');
      if (payload.isError === true) group.errors++;
    } else {
      group.labels.add(event.text ?? event.kind);
    }
  }
  return groups.map(({ first, kind, ids, labels, tool, calls, errors }) => {
    const prefix = tool ? tool + (calls > 1 ? ' ×' + calls : '') : '';
    const description = [prefix, [...labels].join(' / ')].filter(Boolean).join(': ');
    return {
      id: first.id,
      eventIds: ids,
      kind,
      sessionId: first.sessionId,
      agentId: first.agentId,
      ...(first.turnId ? { turnId: first.turnId } : {}),
      ...(first.timestamp ? { startedAt: first.timestamp } : {}),
      description: description.replace(/\s+/g, ' ').trim() + (errors ? ` [${errors} failed]` : ''),
    };
  });
}

export const actionStage: SessionStage<'trace.events', 'trace.actions'> = {
  scope: 'session',
  id: 'trajectory.group-actions',
  version: '1',
  execution: 'deterministic',
  reads: ['trace.events'],
  writes: 'trace.actions',
  async run({ inputs }, context) {
    context.signal.throwIfAborted();
    return groupActions(inputs['trace.events']);
  },
};
export default plugin(
  'stage',
  actionStage.id,
  'Group observed messages and tool calls into actions',
  () => actionStage,
);
