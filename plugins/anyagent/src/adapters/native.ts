import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  JsonObject,
  SessionOptions,
  Usage,
} from '../core/types.js';
import type { ModelMessage, ModelProvider, ModelToolCall } from '../models/types.js';
import { OpenAIChatModel } from '../models/openai.js';
import { AnyAgentError, abortable, errorMessage } from '../core/errors.js';
import { checkOptions } from './shared.js';

export class NativeAdapter implements AgentAdapter {
  readonly id = 'native';
  readonly llmProtocols = ['chat-completions'] as const;
  readonly capabilities = {
    tools: true,
    mcp: true,
    resume: true,
    cancellation: true,
    nativeToolApproval: false,
    nativeTools: false,
    textStreaming: true,
    customModelEndpoint: true,
  };
  constructor(private model?: ModelProvider) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, []);
    if (options.llm && this.model)
      throw new AnyAgentError(
        'CONFLICTING_MODEL',
        'Choose a configured LLM service or a custom ModelProvider, not both.',
      );
  }
  async run(context: AdapterContext): Promise<{ output: string; usage?: Usage | undefined }> {
    const model = context.llm
      ? new OpenAIChatModel(context.llm)
      : (this.model ?? new OpenAIChatModel());
    const messages = (Array.isArray(context.state.messages)
      ? structuredClone(context.state.messages)
      : []) as unknown as ModelMessage[];
    messages.push({ role: 'user', content: context.prompt });
    const save = () =>
      context.setState({ messages: JSON.parse(JSON.stringify(messages)) } as JsonObject);
    let total: Usage | undefined;
    try {
      for (let step = 0; step < (context.agent.maxSteps ?? 20); step++) {
        context.signal.throwIfAborted();
        const calls: ModelToolCall[] = [];
        let text = '';
        const stream = model.stream({
          model: context.model,
          messages: [
            ...(context.agent.instructions
              ? [{ role: 'system' as const, content: context.agent.instructions }]
              : []),
            ...messages,
          ],
          tools: context.tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
          signal: context.signal,
        });
        const iterator = stream[Symbol.asyncIterator]();
        while (true) {
          const next = await abortable(iterator.next(), context.signal);
          if (next.done) break;
          const chunk = next.value;
          if (chunk.type === 'text') {
            text += chunk.text;
            context.emit({ type: 'message.delta', text: chunk.text });
          }
          if (chunk.type === 'tool') calls.push(chunk.call);
          if (chunk.type === 'usage') {
            total ??= {};
            for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
              const value = chunk.usage[key];
              if (value !== undefined) total[key] = (total[key] ?? 0) + value;
            }
            context.emit({ type: 'usage.updated', usage: { ...total } });
          }
        }
        messages.push({
          role: 'assistant',
          content: text,
          ...(calls.length ? { toolCalls: calls } : {}),
        });
        context.emit({ type: 'message.completed', text });
        if (!calls.length) {
          save();
          return { output: text, usage: total };
        }
        const seenIds = new Set<string>();
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i]!;
          if (seenIds.has(call.id))
            throw new AnyAgentError('INVALID_TOOL_CALL', 'Model repeated a tool call ID.');
          seenIds.add(call.id);
          try {
            let input: unknown;
            try {
              input = JSON.parse(call.arguments);
            } catch {
              throw new AnyAgentError(
                'INVALID_ARGUMENTS',
                `Invalid JSON arguments for ${call.name}.`,
              );
            }
            const result = await context.callTool(call.name, input, call.id);
            messages.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(result) });
          } catch (error) {
            messages.push({
              role: 'tool',
              toolCallId: call.id,
              content: `Tool did not complete: ${errorMessage(error)}`,
            });
            if (context.signal.aborted) {
              for (const remaining of calls.slice(i + 1))
                messages.push({
                  role: 'tool',
                  toolCallId: remaining.id,
                  content: 'Not executed: run cancelled.',
                });
              throw error;
            }
          }
          save();
        }
      }
      throw new AnyAgentError(
        'STEP_LIMIT',
        `Agent reached its ${context.agent.maxSteps ?? 20}-step limit.`,
      );
    } finally {
      save();
    }
  }
}
