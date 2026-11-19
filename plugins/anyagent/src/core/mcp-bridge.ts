import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { AdapterContext } from './types.js';
import { errorMessage } from './errors.js';

export async function readBody(request: IncomingMessage, limit = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('Request body is too large.');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
export function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}
export function equalSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Per-run, loopback-only MCP facade. Every backend uses the same policy and tools. */
export async function startToolBridge(context: AdapterContext): Promise<{
  url: string;
  token: string;
  close(): Promise<void>;
}> {
  const token = randomBytes(32).toString('base64url');
  const transports = new Set<StreamableHTTPServerTransport>();
  const http = createServer((request, response) => {
    void (async () => {
      if (request.url !== '/mcp') return json(response, 404, { error: 'Not found' });
      if (!equalSecret(request.headers.authorization ?? '', `Bearer ${token}`))
        return json(response, 401, { error: 'Unauthorized' });
      if (request.method !== 'POST') return json(response, 405, { error: 'Use POST' });
      if (context.signal.aborted) return json(response, 409, { error: 'Run ended' });
      const server = new Server(
        { name: 'anyagent-tools', version: '0.1.0' },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: context.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: tool.effect === 'read' },
        })),
      }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const result = await context.callTool(request.params.name, request.params.arguments ?? {});
        return { ...result };
      });
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      transports.add(transport);
      response.on('close', () => {
        transports.delete(transport);
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, await readBody(request));
    })().catch((error) => {
      if (!response.headersSent) json(response, 500, { error: errorMessage(error) });
      else response.end();
    });
  });
  http.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('MCP bridge failed to bind.');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    token,
    async close() {
      await Promise.allSettled([...transports].map((t) => t.close()));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
