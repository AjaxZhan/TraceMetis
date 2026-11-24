import { tmpdir } from 'node:os';
import type * as ClaudeSdk from '@anthropic-ai/claude-agent-sdk';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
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
import {
  askQuestions,
  checkOptions,
  modelChoices,
  nativeEffect,
  ownedMcpTool,
  silentPrompt,
} from './shared.js';

type ClaudeModule = Pick<typeof ClaudeSdk, 'query'>;
export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly llmProtocols = ['anthropic-messages'] as const;
  readonly capabilities = {
    textOnly: true,
    outputLimit: 'request-and-result' as const,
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
    // Keep optional vendor declarations out of the public SDK type graph.
    private options: { env?: NodeJS.ProcessEnv; load?: () => Promise<unknown> } = {},
  ) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, []);
  }
  private async sdk(): Promise<ClaudeModule> {
    try {
      return (await (
        this.options.load ?? (() => import('@anthropic-ai/claude-agent-sdk'))
      )()) as ClaudeModule;
    } catch (error) {
      throw new AnyAgentError(
        'SDK_UNAVAILABLE',
        `Install @anthropic-ai/claude-agent-sdk. ${String(error)}`,
      );
    }
  }
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    const sdk = await this.sdk();
    signal.throwIfAborted();
    const silent = silentPrompt();
    const abortController = new AbortController();
    const stop = () => abortController.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const session = sdk.query({
      prompt: silent.prompt,
      options: {
        cwd: tmpdir(),
        ...(this.options.env ? { env: { ...process.env, ...this.options.env } } : {}),
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
      },
    });
    try {
      return modelChoices(await abortable(session.supportedModels(), signal), (m) => ({
        id: m.value,
        name: m.displayName,
        description: m.description,
        isDefault: m.value === 'default',
      }));
    } finally {
      signal.removeEventListener('abort', stop);
      silent.end();
      session.close();
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    const sdk = await this.sdk();
    const textOnly = context.agent.textOnly;
    const bridge = textOnly ? undefined : await startToolBridge(context);
    let reportedModel: string | undefined;
    let output = '';
    let usage: Usage | undefined;
    let gotResult = false;
    const options: Options = {
      cwd: context.workspace,
      ...(context.model === undefined ? {} : { model: context.model }),
      ...(!this.options.env && !context.llm && !context.maxOutputTokens && !textOnly
        ? {}
        : {
            env: {
              ...(context.llm
                ? externalModelEnv(context.llm, this.options.env)
                : { ...process.env, ...this.options.env }),
              ...(context.maxOutputTokens
                ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(context.maxOutputTokens) }
                : {}),
              ...(textOnly
                ? {
                    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
                    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                  }
                : {}),
            },
          }),
      ...(string(context.state.sessionId) ? { resume: string(context.state.sessionId) } : {}),
      systemPrompt: textOnly
        ? context.agent.instructions
        : { type: 'preset', preset: 'claude_code', append: context.agent.instructions },
      ...(context.agent.builtins ? {} : { tools: [] }),
      settingSources: [],
      strictMcpConfig: true,
      ...(textOnly
        ? {
            plugins: [],
            extraArgs: { 'disable-slash-commands': null },
            settings: {
              autoMemoryEnabled: false,
              claudeMdExcludes: ['**/*'],
              disableAllHooks: true,
            },
          }
        : {}),
      mcpServers: bridge
        ? {
            anyagent: {
              type: 'http',
              url: bridge.url,
              headers: { Authorization: `Bearer ${bridge.token}` },
            },
          }
        : {},
      includePartialMessages: true,
      maxTurns: context.agent.maxSteps ?? 20,
      abortController: new AbortController(),
      permissionMode: 'default',
      hooks: {
        PreToolUse: [
          {
            onFailure: 'block',
            timeout: 3600,
            hooks: [
              async (input) => {
                if (input.hook_event_name !== 'PreToolUse') return {};
                if (ownedMcpTool(input.tool_name)) return {};
                if (input.tool_name === 'AskUserQuestion') return {};
                const allowed =
                  !!context.agent.builtins &&
                  (await context.authorize({
                    tool: input.tool_name,
                    input: input.tool_input,
                    effect: nativeEffect(input.tool_name),
                  }));
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: allowed ? 'allow' : 'deny',
                  },
                };
              },
            ],
          },
        ],
      },
      canUseTool: async (name, input) => {
        if (textOnly) return { behavior: 'deny', message: 'Text-only session' };
        if (name === 'AskUserQuestion') {
          const answers = await askQuestions(context, input);
          return {
            behavior: 'allow',
            updatedInput: {
              ...input,
              answers: Object.fromEntries(
                Object.entries(answers).map(([k, v]) => [k, v.join(', ')]),
              ),
            },
          };
        }
        if (ownedMcpTool(name)) return { behavior: 'allow', updatedInput: input };
        const allow =
          !!context.agent.builtins &&
          (await context.authorize({ tool: name, input, effect: nativeEffect(name) }));
        return allow
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Denied by AnyAgent policy.' };
      },
    };
    const cancel = () => options.abortController!.abort(context.signal.reason);
    context.signal.addEventListener('abort', cancel, { once: true });
    if (context.signal.aborted) cancel();
    const tools = new Map<string, string>();
    try {
      for await (const message of sdk.query({ prompt: context.prompt, options })) {
        if ('session_id' in message && typeof message.session_id === 'string')
          context.setState({ sessionId: message.session_id });
        if (message.type === 'stream_event' && !message.parent_tool_use_id) {
          const event = object(message.event);
          const delta = object(event.delta);
          if (event.type === 'content_block_delta' && delta.type === 'text_delta')
            context.emit({ type: 'message.delta', text: string(delta.text) });
        }
        if (
          textOnly &&
          message.type === 'system' &&
          message.subtype === 'init' &&
          (message.tools.length || message.mcp_servers.length)
        )
          throw new AnyAgentError(
            'UNEXPECTED_TOOLS',
            'Claude initialized tools in a text-only session.',
          );
        if (message.type === 'assistant') {
          if (
            textOnly &&
            message.message.content.some(
              (p) => p.type === 'tool_use' || p.type === 'server_tool_use',
            )
          )
            throw new AnyAgentError(
              'UNEXPECTED_TOOLS',
              'Claude requested a tool in a text-only session.',
            );
          if (message.message.model) reportedModel = message.message.model;
          const parts = message.message.content;
          if (!message.parent_tool_use_id) {
            const text = parts
              .filter((p) => p.type === 'text')
              .map((p) => ('text' in p ? p.text : ''))
              .join('');
            if (text) {
              output = text;
              context.emit({ type: 'message.completed', text });
            }
          }
          for (const part of parts)
            if (part.type === 'tool_use' && !ownedMcpTool(part.name)) {
              tools.set(part.id, part.name);
              context.emit({
                type: 'tool.started',
                callId: part.id,
                name: part.name,
                input: part.input,
              });
            }
        }
        if (message.type === 'user' && Array.isArray(message.message.content)) {
          for (const part of message.message.content)
            if (part.type === 'tool_result') {
              const name = tools.get(part.tool_use_id);
              if (name)
                context.emit({
                  type: 'tool.completed',
                  callId: part.tool_use_id,
                  name,
                  result: {
                    ...toolResult(part.content),
                    ...(part.is_error === undefined ? {} : { isError: part.is_error }),
                  },
                });
            }
        }
        if (message.type === 'result') {
          gotResult = true;
          if (message.subtype !== 'success')
            throw new AnyAgentError('BACKEND_FAILED', message.errors.join('\n'));
          if (message.is_error)
            throw new AnyAgentError('BACKEND_FAILED', 'Claude returned an API error.');
          output = message.result;
          const models = Object.keys(message.modelUsage ?? {});
          if (!reportedModel && models.length === 1) reportedModel = models[0];
          usage = {
            inputTokens:
              message.usage.input_tokens +
              (message.usage.cache_read_input_tokens ?? 0) +
              (message.usage.cache_creation_input_tokens ?? 0),
            outputTokens: message.usage.output_tokens,
          };
          context.emit({ type: 'usage.updated', usage });
          context.emit({ type: 'message.completed', text: output });
        }
      }
      context.signal.throwIfAborted();
      if (!gotResult)
        throw new AnyAgentError('INCOMPLETE_RESPONSE', 'Claude stream ended without a result.');
      return { output, usage, reportedModel };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      await bridge?.close();
    }
  }
}

function externalModelEnv(
  service: NonNullable<AdapterContext['llm']>,
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  // SDK env replaces the child environment. Keep the host environment untouched,
  // and explicitly select the gateway instead of inherited subscription/cloud auth.
  for (const name of [
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'CLAUDE_CODE_USE_GATEWAY',
    'CLAUDE_CODE_USE_MANTLE',
    'ANTHROPIC_CUSTOM_HEADERS',
  ])
    delete env[name];
  Object.assign(env, {
    ANTHROPIC_API_KEY: service.apiKey,
    ANTHROPIC_BASE_URL: service.baseURL,
    ANTHROPIC_MODEL: service.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: service.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: service.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: service.model,
    ANTHROPIC_SMALL_FAST_MODEL: service.model,
  });
  return env;
}
