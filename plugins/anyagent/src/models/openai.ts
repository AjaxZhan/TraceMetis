import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ModelChunk, ModelProvider, ModelRequest, ModelToolCall } from './types.js';
import { AnyAgentError } from '../core/errors.js';

/** OpenAI-compatible chat-completion transport; AnyAgent owns the tool loop. */
export class OpenAIChatModel implements ModelProvider {
  private client?: OpenAI;
  constructor(private options: { apiKey?: string; baseURL?: string; model?: string } = {}) {}
  async *stream(request: ModelRequest): AsyncGenerator<ModelChunk> {
    const apiKey = this.options.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey)
      throw new AnyAgentError(
        'MISSING_API_KEY',
        'Native backend needs OPENAI_API_KEY. For a local endpoint, set OPENAI_BASE_URL and its API key. Try --demo for an offline walkthrough.',
      );
    const model = request.model ?? this.options.model ?? process.env.OPENAI_MODEL;
    if (!model)
      throw new AnyAgentError(
        'MISSING_MODEL',
        'Choose a model with --model, OPENAI_MODEL, or SessionOptions.model.',
      );
    this.client ??= new OpenAI({
      apiKey,
      baseURL: this.options.baseURL ?? process.env.OPENAI_BASE_URL,
      maxRetries: 0,
    });
    const messages: ChatCompletionMessageParam[] = request.messages.map((message) => {
      if (message.role === 'tool')
        return { role: 'tool', tool_call_id: message.toolCallId!, content: message.content };
      if (message.role === 'assistant')
        return {
          role: 'assistant',
          content: message.content || null,
          ...(message.toolCalls?.length
            ? {
                tool_calls: message.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function' as const,
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        };
      return { role: message.role, content: message.content };
    });
    const stream = await this.client.chat.completions.create(
      {
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(request.tools.length
          ? {
              tools: request.tools.map((tool) => ({
                type: 'function' as const,
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.inputSchema,
                },
              })),
            }
          : {}),
      },
      { signal: request.signal },
    );
    const calls = new Map<number, ModelToolCall>();
    let finishReason: string | null = null;
    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (choice?.delta.content) yield { type: 'text', text: choice.delta.content };
      for (const delta of choice?.delta.tool_calls ?? []) {
        const call = calls.get(delta.index) ?? { id: '', name: '', arguments: '' };
        if (delta.id) call.id += delta.id;
        if (delta.function?.name) call.name += delta.function.name;
        if (delta.function?.arguments) call.arguments += delta.function.arguments;
        calls.set(delta.index, call);
      }
      if (chunk.usage)
        yield {
          type: 'usage',
          usage: {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens,
          },
        };
    }
    if (finishReason === 'length' || finishReason === 'content_filter')
      throw new AnyAgentError('INCOMPLETE_RESPONSE', `Model stopped with ${finishReason}.`);
    if (!finishReason)
      throw new AnyAgentError('INCOMPLETE_RESPONSE', 'Model stream ended without a finish reason.');
    for (const call of calls.values()) {
      if (!call.id || !call.name)
        throw new AnyAgentError('INVALID_TOOL_CALL', 'Model returned an incomplete tool call.');
      yield { type: 'tool', call };
    }
  }
}
