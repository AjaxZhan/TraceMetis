import type { JsonSchema, Usage } from '../core/types.js';
export interface ModelToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
}
export interface ModelRequest {
  model?: string | undefined;
  messages: ModelMessage[];
  tools: Array<{ name: string; description: string; inputSchema: JsonSchema }>;
  signal: AbortSignal;
}
export type ModelChunk =
  | { type: 'text'; text: string }
  | { type: 'tool'; call: ModelToolCall }
  | { type: 'usage'; usage: Usage };
export interface ModelProvider {
  stream(request: ModelRequest): AsyncIterable<ModelChunk>;
}
