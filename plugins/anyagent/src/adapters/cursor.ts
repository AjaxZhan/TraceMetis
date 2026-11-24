import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type * as CursorSdk from '@grok/agent-sdk';
import type { AgentConfig, SessionEvent } from '@grok/agent-sdk';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { AnyAgentError, abortable, object, string } from '../core/errors.js';
import { toolResult } from '../core/definition.js';
import { checkOptions, modelChoices } from './shared.js';

type CursorAgentModule = Pick<typeof CursorSdk, 'serve' | 'defineAgent' | 'defineTool' | 'emptyFs'>;
const STATE_VERSION = 'cursor-agent-sdk-v1';
/** Cursor's filesystem-first Agent SDK, documented at cursor.com/docs/agent-sdk. */
export class CursorAdapter implements AgentAdapter {
  readonly id = 'cursor';
  readonly capabilities = {
    textOnly: true,
    outputLimit: 'result' as const,
    tools: true,
    mcp: true,
    resume: true,
    cancellation: true,
    nativeToolApproval: false,
    nativeTools: true,
    textStreaming: true,
  };
  // The optional vendor's types must not leak into consumer declarations.
  constructor(
    private options: {
      stateRoot?: string;
      load?: () => Promise<unknown>;
      http?: typeof fetch;
      /**
       * Lists the account's models as `Cursor.models.list` rows. Agent SDK keeps its stored
       * login internal, so the host that can reach it supplies this.
       */
      models?: () => Promise<unknown>;
    } = {},
  ) {}
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    signal.throwIfAborted();
    if (!this.options.models)
      throw new AnyAgentError('SDK_UNAVAILABLE', 'No way to list Cursor models was given.');
    const rows = await abortable(this.options.models(), signal);
    return modelChoices(rows, (m) => ({
      id: m.id,
      name: m.displayName,
      description: m.description,
    }));
  }
  validate(agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, []);
    if (agent.maxSteps !== undefined)
      throw new AnyAgentError(
        'UNSUPPORTED_CAPABILITY',
        'Cursor Agent SDK does not expose a maxSteps limit. Use cancellation for an application deadline.',
      );
    if (
      agent.builtins &&
      (options.policy?.mode !== 'allow' ||
        options.policy.denyTools?.length ||
        options.policy.allowTools?.length)
    )
      throw new AnyAgentError(
        'UNSUPPORTED_POLICY',
        'Cursor Agent SDK cannot route every built-in tool through AnyAgent approvals. Use shared tools, or explicitly allow native tools with policy.mode="allow" and no tool filters.',
      );
  }
  async run(context: AdapterContext): Promise<{ output: string; usage?: Usage | undefined }> {
    if (Object.keys(context.state).length && context.state.version !== STATE_VERSION)
      throw new AnyAgentError(
        'INCOMPATIBLE_SESSION',
        'This Cursor session uses the former low-level SDK. Start a new session for Cursor Agent SDK.',
      );
    let sdk: CursorAgentModule;
    try {
      sdk = (await (this.options.load ?? (() => import('@grok/agent-sdk')))()) as CursorAgentModule;
    } catch (error) {
      throw new AnyAgentError('SDK_UNAVAILABLE', `Install @grok/agent-sdk. ${String(error)}`);
    }
    context.signal.throwIfAborted();
    const stateRoot = join(
      this.options.stateRoot ?? join(context.workspace, '.anyagent', 'cursor'),
      context.sessionId,
    );
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(stateRoot, '.runtime-'));
    let server: Awaited<ReturnType<CursorAgentModule['serve']>> | undefined;
    let sessionId = string(context.state.sessionId);
    let accepted = false;
    let terminal = false;
    const token = randomBytes(32).toString('base64url');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const request = async (path: string, body?: unknown) => {
      const response = await (this.options.http ?? fetch)(`${server!.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Finish admission even on cancellation, so its returned session can be stopped.
        signal: AbortSignal.timeout(30_000),
      });
      const value = object(await response.json());
      if (!response.ok || value.ok === false)
        throw new AnyAgentError(
          'BACKEND_FAILED',
          string(value.message) ||
            string(value.error) ||
            `Cursor Agent SDK HTTP ${response.status}`,
        );
      return value;
    };
    try {
      await mkdir(join(directory, 'bot', 'tools'), { recursive: true });
      await mkdir(stateRoot, { recursive: true, mode: 0o700 });
      const model = context.model ?? process.env.CURSOR_MODEL;
      const config: AgentConfig = {
        name: context.agent.name,
        ...(model ? { model } : {}),
        ...(context.agent.builtins
          ? { local: { workspaceDir: context.workspace } }
          : { tools: [], fs: sdk.emptyFs(), skills: false }),
      };
      const modules = new Map<string, unknown>();
      const sharedTools = new Set<string>();
      const reservedNames = new Set(context.tools.map((tool) => tool.name));
      modules.set(join(directory, 'bot', 'agent.ts'), sdk.defineAgent(config));
      for (const tool of context.tools) {
        // Agent SDK reserves "__" for extension contributions. Keep a stable,
        // collision-checked alias for canonical MCP names such as docs__search.
        let name = tool.name;
        if (name.includes('__')) {
          const base = `aa_${name.replace(/_+/g, '_').slice(0, 28)}_${createHash('sha256').update(name).digest('hex').slice(0, 20)}`;
          name = base;
          for (let suffix = 1; reservedNames.has(name); suffix++) name = `${base}_${suffix}`;
        }
        reservedNames.add(name);
        sharedTools.add(name);
        modules.set(
          join(directory, 'bot', 'tools', `${name}.ts`),
          sdk.defineTool({
            description:
              name === tool.name
                ? tool.description
                : `AnyAgent tool ${tool.name}. ${tool.description}`,
            inputSchema: tool.inputSchema,
            effect: tool.effect === 'read' ? 'read' : 'write',
            // The registry owns validation, approval, events and execution, including upstream MCP.
            execute: (input, sdkContext) =>
              context.callTool(tool.name, input, sdkContext.toolCallId),
          }),
        );
      }
      await writeFile(join(directory, 'bot', 'instructions.md'), context.agent.instructions, {
        mode: 0o600,
      });
      for (const path of modules.keys())
        await writeFile(path, '// Loaded by AnyAgent through the Agent SDK discovery API.\n', {
          mode: 0o600,
        });
      server = await sdk.serve(directory, {
        mode: 'single',
        host: '127.0.0.1',
        port: 0,
        stateRoot,
        authToken: token,
        schedules: false,
        reminders: false,
        playground: false,
        docs: false,
        logger: () => {},
        discovery: {
          importModule: async (path) => {
            const definition = modules.get(resolve(path));
            if (!definition) throw new Error(`Unexpected generated Agent SDK module: ${path}`);
            return { default: definition };
          },
        },
      });
      context.signal.throwIfAborted();
      // Start after all previous events, including cancellation/recovery events. The SDK
      // keeps the durable native conversation in stateRoot; rotating continuation tokens
      // are application state, never vendor API credentials.
      let startIndex = 0;
      if (sessionId) {
        await request(`/v1/session/${encodeURIComponent(sessionId)}/stop`, {});
        const history = await request(
          `/v1/session/${encodeURIComponent(sessionId)}/events?format=json`,
        );
        if (!Array.isArray(history.events))
          throw new AnyAgentError(
            'PROTOCOL_ERROR',
            'Cursor Agent SDK returned no session event history.',
          );
        for (const event of history.events) {
          const index = object(event).index;
          if (typeof index === 'number' && Number.isSafeInteger(index))
            startIndex = Math.max(startIndex, index + 1);
        }
      }
      context.signal.throwIfAborted();
      const admitted = await request(
        sessionId ? `/v1/session/${encodeURIComponent(sessionId)}` : '/v1/session',
        {
          message: context.prompt,
          ...(sessionId ? { continuationToken: context.state.continuationToken } : {}),
        },
      );
      sessionId = string(admitted.sessionId);
      const continuationToken = string(admitted.continuationToken);
      if (!sessionId || !continuationToken)
        throw new AnyAgentError(
          'PROTOCOL_ERROR',
          'Cursor Agent SDK did not return session continuation state.',
        );
      accepted = true;
      context.setState({ version: STATE_VERSION, sessionId, continuationToken });
      context.signal.throwIfAborted();
      const response = await (this.options.http ?? fetch)(
        `${server.url}/v1/session/${encodeURIComponent(sessionId)}/stream?startIndex=${startIndex}`,
        { headers, signal: context.signal },
      );
      if (!response.ok)
        throw new AnyAgentError(
          'BACKEND_FAILED',
          `Cursor Agent SDK stream HTTP ${response.status}.`,
        );
      let output = '';
      let usage: Usage | undefined;
      let activeTurn: string | undefined;
      for await (const event of readEvents(response)) {
        context.signal.throwIfAborted();
        if (event.sessionId !== sessionId || event.index < startIndex) continue;
        if (event.type === 'turn.started') activeTurn = event.turnId;
        if (event.type === 'session.failed')
          throw new AnyAgentError('BACKEND_FAILED', event.data.message);
        if (!activeTurn || event.turnId !== activeTurn) continue;
        if (event.type === 'message.appended' && !event.data.parentCallId)
          context.emit({ type: 'message.delta', text: event.data.delta });
        if (event.type === 'message.completed' && !event.data.parentCallId) {
          output = event.data.text;
          context.emit({ type: 'message.completed', text: output });
        }
        if (
          context.agent.textOnly &&
          (event.type === 'actions.requested' || event.type === 'action.result')
        )
          throw new AnyAgentError(
            'UNEXPECTED_TOOLS',
            'Cursor requested a tool in a text-only session.',
          );
        if (event.type === 'actions.requested')
          for (const call of event.data.calls)
            if (!sharedTools.has(call.toolName))
              context.emit({
                type: 'tool.started',
                callId: call.callId,
                name: call.toolName,
                input: call.args,
              });
        if (event.type === 'action.result' && !sharedTools.has(event.data.toolName))
          context.emit({
            type: 'tool.completed',
            callId: event.data.callId,
            name: event.data.toolName,
            result: { ...toolResult(event.data.output), isError: event.data.isError },
          });
        if (event.type === 'turn.failed') {
          terminal = true;
          throw new AnyAgentError('BACKEND_FAILED', event.data.message);
        }
        if (event.type === 'turn.completed') {
          terminal = true;
          output = event.data.result ?? output;
          if (event.data.usage) {
            usage = {
              inputTokens: event.data.usage.inputTokens,
              outputTokens: event.data.usage.outputTokens,
            };
            context.emit({ type: 'usage.updated', usage });
          }
          context.emit({ type: 'message.completed', text: output });
          return { output, usage };
        }
      }
      throw new AnyAgentError(
        'INCOMPLETE_RESPONSE',
        'Cursor Agent SDK stream ended before the turn completed.',
      );
    } finally {
      try {
        if (server && accepted && !terminal && sessionId)
          await request(`/v1/session/${encodeURIComponent(sessionId)}/stop`, {});
      } finally {
        try {
          await server?.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  }
}

async function* readEvents(response: Response): AsyncGenerator<SessionEvent> {
  if (!response.body)
    throw new AnyAgentError('PROTOCOL_ERROR', 'Cursor Agent SDK returned no event stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as SessionEvent;
      }
      if (buffer.length > 8 * 1024 * 1024)
        throw new AnyAgentError('PROTOCOL_ERROR', 'Cursor Agent SDK event exceeds 8 MiB.');
      if (done) {
        if (buffer.trim()) yield JSON.parse(buffer) as SessionEvent;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
