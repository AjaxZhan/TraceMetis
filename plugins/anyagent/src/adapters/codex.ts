import { tmpdir } from 'node:os';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { startToolBridge } from '../core/mcp-bridge.js';
import { AnyAgentError, abortable, object, string } from '../core/errors.js';
import { toolResult } from '../core/definition.js';
import { askQuestions, checkOptions, modelChoices } from './shared.js';
import { JsonRpcProcess } from './jsonrpc.js';

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly llmProtocols = ['responses'] as const;
  readonly capabilities = {
    textOnly: true,
    outputLimit: 'result' as const,
    tools: true,
    mcp: true,
    resume: true,
    cancellation: true,
    nativeToolApproval: true,
    nativeTools: true,
    textStreaming: true,
    customModelEndpoint: true,
  };
  constructor(
    private processOptions: { command?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {},
  ) {}
  validate(agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, ['effort']);
    if (agent.maxSteps !== undefined)
      throw new AnyAgentError(
        'UNSUPPORTED_CAPABILITY',
        'Codex App Server does not expose a maxSteps limit. Omit it and use cancellation for an application deadline.',
      );
    if (
      options.options?.effort !== undefined &&
      !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(
        String(options.options.effort),
      )
    ) {
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported Codex reasoning effort.');
    }
  }
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    signal.throwIfAborted();
    const rpc = new JsonRpcProcess(
      this.processOptions.command ?? 'codex',
      [...(this.processOptions.args ?? ['app-server', '--listen', 'stdio://'])],
      tmpdir(),
      this.processOptions.env ?? process.env,
    );
    const ask = (method: string, params: unknown) =>
      abortable(rpc.request(method, params, 30_000), signal);
    try {
      await ask('initialize', {
        clientInfo: { name: 'anyagent', title: 'AnyAgent', version: '0.1.0' },
        capabilities: {},
      });
      rpc.notify('initialized');
      const rows: unknown[] = [];
      let cursor: string | undefined;
      // A server that repeats its cursor must not keep the list open forever.
      for (let page = 0; page < 20; page++) {
        const result = object(await ask('model/list', cursor ? { cursor } : {}));
        if (Array.isArray(result.data)) rows.push(...result.data);
        cursor = string(result.nextCursor) || undefined;
        if (!cursor) break;
      }
      return modelChoices(
        rows.filter((m) => object(m).hidden !== true),
        (m) => ({
          id: m.model ?? m.id,
          name: m.displayName,
          description: m.description,
          isDefault: m.isDefault,
        }),
      );
    } finally {
      await rpc.close();
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    const textOnly = context.agent.textOnly;
    const bridge = textOnly ? undefined : await startToolBridge(context);
    // The server checks its active provider before starting or resuming each turn.
    const externalProvider = context.llm
      ? {
          name: 'AnyAgent external LLM',
          base_url: context.llm.baseURL,
          env_key: 'ANYAGENT_LLM_API_KEY',
          wire_api: 'responses',
          requires_openai_auth: false,
          request_max_retries: 0,
          stream_max_retries: 0,
        }
      : undefined;
    const args = [...(this.processOptions.args ?? ['app-server', '--listen', 'stdio://'])];
    if (externalProvider) {
      args.push('-c', 'model_provider="anyagent_external"');
      for (const [key, value] of Object.entries(externalProvider))
        args.push('-c', 'model_providers.anyagent_external.' + key + '=' + JSON.stringify(value));
    }
    const rpc = new JsonRpcProcess(
      this.processOptions.command ?? 'codex',
      args,
      context.workspace,
      {
        ...(this.processOptions.env ?? process.env),
        ...(context.llm ? { ANYAGENT_LLM_API_KEY: context.llm.apiKey } : {}),
      },
    );
    let threadId = '';
    let turnId = '';
    let output = '';
    let usage: Usage | undefined;
    let complete!: (turn: Record<string, unknown>) => void;
    let fail!: (error: Error) => void;
    const completion = new Promise<Record<string, unknown>>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    // A process can fail during initialize, before completion is awaited.
    void completion.catch(() => {});
    const removeFatal = rpc.onFatal(fail);
    const removeNotifications = rpc.onNotification((method, params) => {
      if (params.threadId && threadId && params.threadId !== threadId) return;
      if (method === 'turn/started') turnId = string(object(params.turn).id);
      if (method === 'item/agentMessage/delta') {
        const text = string(params.delta);
        context.emit({ type: 'message.delta', text });
      }
      if (method === 'item/started' || method === 'item/completed') {
        const item = object(params.item);
        const kind = string(item.type);
        if (textOnly && !['agentMessage', 'userMessage', 'reasoning'].includes(kind)) {
          fail(
            new AnyAgentError(
              'UNEXPECTED_TOOL',
              'Unexpected Codex item in text-only mode: ' + kind,
            ),
          );
          return;
        }
        if (kind === 'agentMessage' && method === 'item/completed') {
          output = string(item.text);
          context.emit({ type: 'message.completed', text: output });
        }
        if (
          ['commandExecution', 'fileChange', 'mcpToolCall'].includes(kind) &&
          !(kind === 'mcpToolCall' && item.server === 'anyagent')
        ) {
          const name =
            kind === 'mcpToolCall' ? `mcp:${string(item.server)}:${string(item.tool)}` : kind;
          if (method === 'item/started')
            context.emit({
              type: 'tool.started',
              callId: string(item.id),
              name,
              input: item.command ?? item.changes ?? item.arguments,
            });
          else
            context.emit({
              type: 'tool.completed',
              callId: string(item.id),
              name,
              result: {
                ...toolResult(item.aggregatedOutput ?? item.result ?? item.changes ?? item.status),
                isError: item.status === 'failed' || item.status === 'declined',
              },
            });
        }
      }
      if (method === 'thread/tokenUsage/updated') {
        const last = object(object(params.tokenUsage).last);
        usage = {};
        for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const)
          if (typeof last[key] === 'number') usage[key] = last[key];
        context.emit({ type: 'usage.updated', usage });
      }
      if (method === 'turn/completed') complete(object(params.turn));
      if (method === 'error' && params.willRetry !== true)
        fail(
          new AnyAgentError(
            'BACKEND_FAILED',
            string(object(params.error).message) || 'Codex failed.',
          ),
        );
    });
    rpc.onRequest = async (method, params) => {
      if (textOnly) {
        const err = new AnyAgentError(
          'UNEXPECTED_INTERACTION',
          'Codex requested ' + method + ' in text-only mode.',
        );
        fail(err);
        throw err;
      }
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        const tool = method.includes('commandExecution') ? 'commandExecution' : 'fileChange';
        const approved =
          !!context.agent.builtins &&
          (await context.authorize({
            tool,
            input: params,
            effect: tool === 'commandExecution' ? 'execute' : 'write',
          }));
        return { decision: approved ? 'accept' : 'decline' };
      }
      if (method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput') {
        const answers = await askQuestions(context, params);
        return {
          answers: Object.fromEntries(
            Object.entries(answers).map(([id, answers]) => [id, { answers }]),
          ),
        };
      }
      if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
      throw new AnyAgentError(
        'UNSUPPORTED_INTERACTION',
        `Unsupported Codex server request: ${method}`,
      );
    };
    const cancel = () => {
      if (threadId && turnId)
        void rpc.request('turn/interrupt', { threadId, turnId }, 1500).catch(() => {});
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    try {
      await abortable(
        rpc.request('initialize', {
          clientInfo: { name: 'anyagent', title: 'AnyAgent', version: '0.1.0' },
          capabilities: textOnly ? { experimentalApi: true } : {},
        }),
        context.signal,
      );
      rpc.notify('initialized');
      const savedId = string(context.state.threadId);
      const parameters = {
        cwd: context.workspace,
        ...(textOnly
          ? {
              baseInstructions: context.agent.instructions,
              ...(savedId
                ? {}
                : {
                    environments: [],
                    dynamicTools: [],
                    selectedCapabilityRoots: [],
                    allowProviderModelFallback: false,
                  }),
              runtimeWorkspaceRoots: [context.workspace],
            }
          : {}),
        model: context.model,
        ...(context.llm ? { modelProvider: 'anyagent_external' } : {}),
        developerInstructions: context.agent.instructions,
        approvalPolicy:
          context.policy.mode === 'allow' && context.agent.builtins ? 'never' : 'untrusted',
        approvalsReviewer: 'user',
        sandbox:
          context.agent.builtins && context.policy.mode !== 'deny'
            ? 'workspace-write'
            : 'read-only',
        config: {
          ...(externalProvider ? { model_providers: { anyagent_external: externalProvider } } : {}),
          mcp_servers: bridge
            ? {
                anyagent: {
                  url: bridge.url,
                  http_headers: { Authorization: `Bearer ${bridge.token}` },
                  startup_timeout_sec: 30,
                  tool_timeout_sec: 3600,
                },
              }
            : {},
          ...(textOnly
            ? {
                project_doc_max_bytes: 0,
              }
            : {}),
          features: {
            ...(textOnly
              ? {
                  plugins: false,
                  hooks: false,
                  plugin_hooks: false,
                  skip_host_skill_discovery: true,
                  omit_skill_descriptions: true,
                  memories: false,
                  skill_search: false,
                  tool_suggest: false,
                  code_mode: false,
                  code_mode_host: false,
                  browser_use: false,
                  image_generation: false,
                  unified_exec: false,
                  multi_agent_v2: false,
                }
              : {}),
            shell_tool: !!context.agent.builtins,
            multi_agent: false,
            apps: false,
            // These auxiliary services can select their own first-party model IDs.
            ...(context.llm ? { memories: false, tool_suggest: false, skill_search: false } : {}),
          },
          web_search: 'disabled',
        },
        ...(savedId ? { threadId: savedId } : {}),
      };
      const started = object(
        await abortable(
          rpc.request(savedId ? 'thread/resume' : 'thread/start', parameters),
          context.signal,
        ),
      );
      threadId = string(object(started.thread).id);
      if (!threadId) throw new AnyAgentError('PROTOCOL_ERROR', 'Codex did not return a thread ID.');
      if (textOnly) {
        if (!Array.isArray(started.instructionSources) || started.instructionSources.length)
          throw new AnyAgentError(
            'UNEXPECTED_CONTEXT',
            'Codex did not confirm an empty instruction source list.',
          );
        const servers = object(
          await abortable(
            rpc.request('mcpServerStatus/list', { threadId, limit: 1 }),
            context.signal,
          ),
        );
        if (!Array.isArray(servers.data) || servers.data.length || servers.nextCursor)
          throw new AnyAgentError(
            'UNEXPECTED_TOOLS',
            'Codex has configured MCP servers in text-only mode.',
          );
      }
      context.setState({ threadId });
      if (!context.agent.builtins && !textOnly)
        context.emit({
          type: 'notice',
          message:
            'Codex native shell is disabled and its workspace is read-only. AnyAgent tools retain their own approvals; other native read capabilities may remain.',
        });
      const startedTurn = object(
        await abortable(
          rpc.request('turn/start', {
            threadId,
            ...(textOnly ? { environments: [] } : {}),
            input: [{ type: 'text', text: context.prompt }],
            ...(context.options.effort ? { effort: context.options.effort } : {}),
          }),
          context.signal,
        ),
      );
      turnId = string(object(startedTurn.turn).id) || turnId;
      const turn = await abortable(completion, context.signal);
      context.signal.throwIfAborted();
      if (turn.status !== 'completed')
        throw new AnyAgentError(
          'BACKEND_FAILED',
          string(object(turn.error).message) || `Codex turn ${String(turn.status)}.`,
        );
      return { output, usage, reportedModel: string(started.model) || undefined };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      removeNotifications();
      removeFatal();
      await rpc.close();
      await bridge?.close();
    }
  }
}
