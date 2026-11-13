import type { Action, SourceRef, TraceEvent, ValidationIssue } from '@tracemetis/contracts';
import type { SessionStageContext } from './context.js';
import type {
  SessionArtifactKey,
  SessionArtifactTypes,
  SessionCheck,
  StageIdentity,
} from './stages.js';

/** An excerpt of recorded reasoning preceding one member of a grouped action. */
export interface ActionIntent {
  readonly actionId: string;
  readonly actionEventId: string;
  readonly reasoningEventId: string;
  readonly source: SourceRef;
  readonly text: string;
  readonly selection: 'intent-cue' | 'last-sentence';
}

export interface ActionReviewInputs {
  readonly actions: readonly Action[];
  readonly intents: readonly ActionIntent[];
}

const intentCue =
  /\b(I['’]ll|I will|I['’]m going to|let me|now I|next I|so I|I need to|I should)\b|我(要|先|会|打算|接下来)/iu;

function excerpt(text: string): Pick<ActionIntent, 'text' | 'selection'> | undefined {
  const paragraph = text
    .trim()
    .split(/\n\s*\n/)
    .at(-1)
    ?.trim();
  if (!paragraph) return;
  const tail = paragraph.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u).slice(-3);
  const matched = tail.filter((sentence) => intentCue.test(sentence));
  const selected = matched.length ? matched.join(' ') : tail[tail.length - 1]!;
  return {
    text: Array.from(selected).slice(0, 400).join(''),
    selection: matched.length ? 'intent-cue' : 'last-sentence',
  };
}

export function reviewInputs(
  events: readonly TraceEvent[],
  actions: readonly Action[],
  sessionId: string,
): ActionReviewInputs {
  const owner = new Map<string, Action>();
  for (const action of actions) {
    if (action.sessionId !== sessionId) throw new Error('Action from a different review session');
    for (const id of action.eventIds) {
      if (owner.has(id)) throw new Error(`Event belongs to multiple actions: ${id}`);
      owner.set(id, action);
    }
  }

  // Look forward from each reasoning block by walking backwards once. Results,
  // including late ones, cannot take the place of the next call or assistant message.
  const nextByAgent = new Map<string, TraceEvent>();
  const intents: ActionIntent[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.sessionId !== sessionId) throw new Error('Event from a different review session');
    if (event.kind === 'user-message' || event.kind === 'agent-finished') {
      nextByAgent.delete(event.agentId);
    } else if (event.kind === 'assistant-message' || event.kind === 'tool-call') {
      nextByAgent.set(event.agentId, event);
    } else if (event.kind === 'reasoning' && event.text) {
      const next = nextByAgent.get(event.agentId);
      if (!next || next.turnId !== event.turnId) continue;
      const selected = excerpt(event.text);
      if (!selected) continue;
      const action = owner.get(next.id);
      if (!action || action.agentId !== next.agentId || action.turnId !== next.turnId) {
        throw new Error(`Missing action in the event's scope: ${next.id}`);
      }
      intents.push({
        ...selected,
        actionId: action.id,
        actionEventId: next.id,
        reasoningEventId: event.id,
        source: event.source,
      });
    }
  }
  return { actions, intents: intents.reverse() };
}

/** Derive the extra evidence inside a check invocation, from this session's full inputs. */
export function createActionIntentCheck<T extends SessionArtifactKey>(
  reviewer: StageIdentity & {
    readonly target: T;
    check(
      output: SessionArtifactTypes[T],
      inputs: ActionReviewInputs,
      context: SessionStageContext,
    ): Promise<readonly ValidationIssue[]>;
  },
): SessionCheck<'trace.events' | 'trace.actions', T> {
  return {
    id: reviewer.id,
    version: `${reviewer.version}+action-intents.1`,
    scope: 'session',
    execution: reviewer.execution,
    target: reviewer.target,
    reads: ['trace.events', 'trace.actions'],
    async check(output, inputs, context) {
      context.signal.throwIfAborted();
      return reviewer.check(
        output,
        reviewInputs(inputs['trace.events'], inputs['trace.actions'], context.sessionId),
        context,
      );
    },
  };
}
