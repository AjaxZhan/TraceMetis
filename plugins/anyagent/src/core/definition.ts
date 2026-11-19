import { createHash } from 'node:crypto';
import type { AgentDefinition, JsonSchema, Tool, ToolContext, ToolResult } from './types.js';
import { AnyAgentError } from './errors.js';

export function toolResult(value: unknown): ToolResult {
  if (value && typeof value === 'object' && 'content' in value && Array.isArray(value.content)) {
    // Tool outputs deliberately use a portable text envelope in v0.1.
    const candidate = value as ToolResult;
    if (candidate.content.every((c) => c.type === 'text' && typeof c.text === 'string'))
      return candidate;
  }
  return {
    content: [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null) },
    ],
  };
}
export function defineTool<T = Record<string, unknown>>(definition: {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  effect?: Tool['effect'];
  execute(input: T, context: ToolContext): unknown | Promise<unknown>;
}): Tool {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(definition.name)) {
    throw new AnyAgentError('INVALID_TOOL_NAME', `Invalid tool name: ${definition.name}`);
  }
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    effect: definition.effect ?? 'write',
    execute: async (input, context) => toolResult(await definition.execute(input as T, context)),
  };
}
export function defineAgent(definition: AgentDefinition): AgentDefinition {
  if (!definition.name.trim()) throw new AnyAgentError('INVALID_AGENT', 'An agent needs a name.');
  if (
    definition.maxSteps !== undefined &&
    (!Number.isInteger(definition.maxSteps) || definition.maxSteps < 1)
  ) {
    throw new AnyAgentError('INVALID_AGENT', 'maxSteps must be a positive integer.');
  }
  return {
    ...definition,
    tools: [...(definition.tools ?? [])],
    mcpServers: [...(definition.mcpServers ?? [])],
  };
}
export function definitionHash(agent: AgentDefinition): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        ...agent,
        tools: agent.tools?.map((tool) => {
          const spec: Partial<Tool> = { ...tool };
          delete spec.execute;
          return spec;
        }),
      }),
    )
    .digest('hex');
}
