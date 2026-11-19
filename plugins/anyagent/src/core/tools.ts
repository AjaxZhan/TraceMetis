import { createHash, randomUUID } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AdapterContext, McpServerConfig, Tool, ToolResult } from './types.js';
import { AnyAgentError, abortable, errorMessage } from './errors.js';
import { toolResult } from './definition.js';

export class ToolRegistry {
  private definitions = new Map<string, { tool: Tool; validate: ValidateFunction }>();
  private clients: Client[] = [];
  private ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
  constructor(tools: Tool[] = []) {
    for (const tool of tools) this.register(tool);
  }
  register(tool: Tool): void {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool.name))
      throw new AnyAgentError('INVALID_TOOL_NAME', `Invalid tool name: ${tool.name}`);
    if (this.definitions.has(tool.name))
      throw new AnyAgentError('DUPLICATE_TOOL', `Duplicate tool: ${tool.name}`);
    this.definitions.set(tool.name, { tool, validate: this.ajv.compile(tool.inputSchema) });
  }
  get tools(): Tool[] {
    return [...this.definitions.values()].map((v) => v.tool);
  }
  async connect(servers: McpServerConfig[], signal: AbortSignal): Promise<void> {
    const names = new Set<string>();
    try {
      for (const config of servers) {
        signal.throwIfAborted();
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(config.name) || names.has(config.name)) {
          throw new AnyAgentError(
            'INVALID_MCP_NAME',
            `Invalid or duplicate MCP server name: ${config.name}`,
          );
        }
        names.add(config.name);
        const client = new Client({ name: 'anyagent', version: '0.1.0' });
        this.clients.push(client);
        const timeoutMs = config.timeoutMs ?? 30_000;
        if (config.transport === 'stdio') {
          const env: Record<string, string> = { ...config.env };
          for (const key of config.envFrom ?? []) {
            const value = process.env[key];
            if (value === undefined)
              throw new AnyAgentError(
                'MISSING_ENV',
                `MCP ${config.name} requires environment variable ${key}.`,
              );
            env[key] = value;
          }
          await abortable(
            client.connect(
              new StdioClientTransport({
                command: config.command,
                ...(config.args ? { args: config.args } : {}),
                ...(config.cwd ? { cwd: config.cwd } : {}),
                env,
                stderr: 'pipe',
              }),
              { timeout: timeoutMs },
            ),
            signal,
          );
        } else {
          const headers: Record<string, string> = {};
          for (const [header, key] of Object.entries(config.headersFromEnv ?? {})) {
            const value = process.env[key];
            if (value === undefined)
              throw new AnyAgentError(
                'MISSING_ENV',
                `MCP ${config.name} requires environment variable ${key}.`,
              );
            headers[header] = value;
          }
          await abortable(
            client.connect(
              new StreamableHTTPClientTransport(new URL(config.url), {
                requestInit: { headers },
              }),
              { timeout: timeoutMs },
            ),
            signal,
          );
        }
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, {
            signal,
            timeout: timeoutMs,
          });
          for (const descriptor of page.tools) {
            const original = `${config.name}__${descriptor.name}`;
            const clean = original.replace(/[^a-zA-Z0-9_-]/g, '_');
            const name =
              clean.length <= 64 && clean === original
                ? clean
                : `${clean.slice(0, 51)}_${createHash('sha256').update(original).digest('hex').slice(0, 12)}`;
            this.register({
              name,
              description: `[MCP ${config.name}] ${descriptor.description ?? descriptor.name}`,
              inputSchema: descriptor.inputSchema,
              effect: config.effect ?? 'write',
              execute: async (input, context) => {
                const result = await client.callTool(
                  { name: descriptor.name, arguments: input as Record<string, unknown> },
                  undefined,
                  { signal: context.signal, timeout: timeoutMs },
                );
                const content = Array.isArray(result.content) ? result.content : [];
                return {
                  isError: result.isError === true,
                  content: content.map((block) => {
                    if (block.type === 'text' && typeof block.text === 'string')
                      return { type: 'text' as const, text: block.text };
                    return { type: 'text' as const, text: JSON.stringify(block) };
                  }),
                };
              },
            });
          }
          cursor = page.nextCursor;
          if (cursor && seenCursors.has(cursor))
            throw new AnyAgentError('MCP_PAGINATION', 'MCP server repeated a pagination cursor.');
          if (cursor) seenCursors.add(cursor);
        } while (cursor);
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async execute(
    name: string,
    input: unknown,
    context: AdapterContext,
    callId: string = randomUUID(),
  ): Promise<ToolResult> {
    context.signal.throwIfAborted();
    const entry = this.definitions.get(name);
    const failure = (message: string) => ({ isError: true, ...toolResult(message) });
    if (!entry) return failure(`Unknown tool: ${name}`);
    if (!entry.validate(input))
      return failure(
        `Invalid arguments for ${name}: ${this.ajv.errorsText(entry.validate.errors)}`,
      );
    if (!(await context.authorize({ tool: name, input, effect: entry.tool.effect }))) {
      const result = failure(`Permission denied for ${name}.`);
      context.emit({ type: 'tool.completed', callId, name, result });
      return result;
    }
    context.signal.throwIfAborted();
    context.emit({ type: 'tool.started', callId, name, input });
    let result: ToolResult;
    try {
      result = await abortable(entry.tool.execute(input, context), context.signal);
    } catch (error) {
      context.signal.throwIfAborted();
      result = failure(errorMessage(error));
    }
    context.emit({ type: 'tool.completed', callId, name, result });
    return result;
  }
  async close(): Promise<void> {
    const clients = this.clients.splice(0);
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}
