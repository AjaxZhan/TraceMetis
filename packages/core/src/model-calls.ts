import type {
  Effort,
  ModelConversation,
  ModelProvider,
  ModelRequest,
  ModelResponse,
} from './ports.js';
import type { RunBudget, RunContext, SessionStageContext } from './context.js';

/** What a run has spent of its budget so far. */
export interface BudgetUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

const BUDGET_UNITS = {
  maxModelCalls: 'model calls',
  maxInputTokens: 'input tokens',
  maxOutputTokens: 'output tokens',
} as const;

/**
 * A run reached a limit of its token budget and stopped. Everything it finished is kept, and a
 * resumed run starts with a fresh budget, so resuming continues where it stopped.
 */
export class BudgetExhausted extends Error {
  constructor(
    /** The `budget.<name>` setting that holds the limit. */
    readonly budget: 'goals' | 'presentation',
    readonly field: keyof typeof BUDGET_UNITS,
    readonly limit: number,
  ) {
    super(
      `This analysis run used up its ${budget === 'goals' ? 'goal analysis' : 'presentation'} token budget ` +
        `(${limit.toLocaleString('en-US')} ${BUDGET_UNITS[field]}). Everything finished so far is kept; ` +
        `resume the analysis to continue with a fresh budget, or raise budget.${budget}.${field} first.`,
    );
    this.name = 'BudgetExhausted';
  }
}

/**
 * Throws once `used` reaches a limit of `budget`, before a call; `after` checks a call's usage
 * instead, which fails only past a limit.
 */
export function checkBudget(
  name: BudgetExhausted['budget'],
  budget: RunBudget,
  used: BudgetUsage,
  after = false,
): void {
  const spent = [
    ['maxModelCalls', used.calls],
    ['maxInputTokens', used.inputTokens],
    ['maxOutputTokens', used.outputTokens],
  ] as const;
  for (const [field, value] of spent)
    if (after ? value > budget[field] : value >= budget[field])
      throw new BudgetExhausted(name, field, budget[field]);
}

export interface ModelCaller {
  /** One question in a fresh conversation, retried in a new one when it fails or answers nothing. */
  once(request: ModelRequest): Promise<ModelResponse>;
  /** A conversation whose first answer is retried like `once`; follow-ups are not retried. */
  conversation(request: ModelRequest): Promise<{
    readonly answer: string;
    /** Undefined when the follow-up failed; the caller keeps the previous result. */
    follow(text: string, effort?: Effort): Promise<string | undefined>;
    close(): Promise<void>;
  }>;
  readonly errors: readonly string[];
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
}

/**
 * Calls within one stage share the context budget: calls, input and output tokens. A call that
 * takes longer than `timeoutMs` fails like any other failed call.
 */
export function modelCaller(
  provider: ModelProvider,
  context: SessionStageContext,
  attempts = 3,
  retryDelayMs = 10_000,
  timeoutMs?: number,
): ModelCaller {
  let calls = 0,
    inputTokens = 0,
    outputTokens = 0;
  const errors: string[] = [];
  const open = async (): Promise<ModelConversation> =>
    provider.openConversation
      ? provider.openConversation(context)
      : {
          generate: (r: ModelRequest, c: RunContext) => provider.generate(r, c),
          close: async () => {},
        };
  async function generate(conversation: ModelConversation, request: ModelRequest) {
    context.signal.throwIfAborted();
    const { budget } = context;
    checkBudget('goals', budget, { calls, inputTokens, outputTokens });
    calls++;
    const limit = Math.min(request.maxOutputTokens, budget.maxOutputTokens - outputTokens);
    const run =
      timeoutMs === undefined
        ? context
        : { ...context, signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]) };
    let response: ModelResponse;
    try {
      response = await conversation.generate({ ...request, maxOutputTokens: limit }, run);
    } catch (error) {
      if (run.signal.aborted && !context.signal.aborted)
        throw new Error(`The model call timed out after ${Math.round(timeoutMs! / 1000)}s`, {
          cause: error,
        });
      throw error;
    }
    if (
      !Number.isSafeInteger(response.inputTokens) ||
      !Number.isSafeInteger(response.outputTokens) ||
      response.inputTokens! < 0 ||
      response.outputTokens! < 0
    )
      throw new Error('Model provider must report token usage');
    inputTokens += response.inputTokens!;
    outputTokens += response.outputTokens!;
    if (!response.content.trim()) throw new Error('The model returned no answer');
    return response;
  }
  async function first(request: ModelRequest) {
    for (let attempt = 1; ; attempt++) {
      const conversation = await open();
      try {
        return { conversation, response: await generate(conversation, request) };
      } catch (error) {
        await conversation.close();
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        if (context.signal.aborted || attempt >= attempts || message.includes('budget'))
          throw error;
        await sleep(retryDelayMs * attempt, context.signal);
      }
    }
  }
  return {
    errors,
    async once(request) {
      const { conversation, response } = await first(request);
      await conversation.close();
      return response;
    },
    async conversation(request) {
      const { conversation, response } = await first(request);
      const messages = [
        ...request.messages,
        { role: 'assistant' as const, content: response.content },
      ];
      return {
        answer: response.content,
        async follow(text, effort) {
          messages.push({ role: 'user', content: text });
          try {
            const next = await generate(conversation, {
              ...request,
              ...(effort ? { effort } : {}),
              messages: [...messages],
            });
            messages.push({ role: 'assistant', content: next.content });
            return next.content;
          } catch (error) {
            if (context.signal.aborted) throw error;
            errors.push(error instanceof Error ? error.message : String(error));
            messages.pop();
            return undefined;
          }
        },
        close: () => conversation.close(),
      };
    },
  };
}
