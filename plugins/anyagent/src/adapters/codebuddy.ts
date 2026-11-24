import { tmpdir } from 'node:os';
import type * as CodeBuddySdk from '@tencent-ai/agent-sdk';
import type { SessionOptions as Options } from '@tencent-ai/agent-sdk';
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

const nativeTools = ['Read', 'Glob', 'Grep', 'LS', 'Bash', 'Edit', 'Write', 'AskUserQuestion'];

type CodeBuddyModule = Pick<
  typeof CodeBuddySdk,
  'unstable_v2_createSession' | 'unstable_v2_resumeSession'
> &
  Partial<Pick<typeof CodeBuddySdk, 'query'>>;
export class CodeBuddyAdapter implements AgentAdapter {
  readonly id = 'codebuddy';
  readonly llmProtocols = ['chat-completions'] as const;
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
    private options: {
      load?: () => Promise<unknown>;
      pathToCodebuddyCode?: string;
      env?: Record<string, string | undefined>;
    } = {},
  ) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, ['effort']);
    if (
      options.options?.effort !== undefined &&
      !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(options.options.effort))
    )
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported CodeBuddy effort.');
  }
  private async sdk(): Promise<CodeBuddyModule> {
    try {
      return (await (
        this.options.load ?? (() => import('@tencent-ai/agent-sdk'))
      )()) as CodeBuddyModule;
    } catch (error) {
      throw new AnyAgentError('SDK_UNAVAILABLE', `Install @tencent-ai/agent-sdk. ${String(error)}`);
    }
  }
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    const { query } = await this.sdk();
    if (!query)
      throw new AnyAgentError('SDK_UNAVAILABLE', 'This CodeBuddy SDK cannot list models.');
    signal.throwIfAborted();
    const silent = silentPrompt();
    const abortController = new AbortController();
    const session = query({
      prompt: silent.prompt,
      options: {
        cwd: tmpdir(),
        env: { ...this.options.env, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        ...(this.options.pathToCodebuddyCode
          ? { pathToCodebuddyCode: this.options.pathToCodebuddyCode }
          : {}),
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
      },
    });
    try {
      // The CLI answers with `id` and `name`, unlike the `value` its declarations name.
      return modelChoices(await abortable(session.supportedModels(), signal), (m) => ({
        id: m.value ?? m.id,
        name: m.displayName ?? m.name,
        description: m.description,
      }));
    } finally {
      silent.end();
      abortController.abort();
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    const sdk = await this.sdk();
    context.signal.throwIfAborted();
    const textOnly = context.agent.textOnly;
    const bridge = textOnly ? undefined : await startToolBridge(context);
    let reportedModel: string | undefined;
    let output = '';
    let usage: Usage | undefined;
    let gotResult = false;
    const decisions = new Map<string, { key: string; result: Promise<boolean> }>();
    const authorize = (name: string, input: unknown, id?: string): Promise<boolean> => {
      if (!context.agent.builtins || !nativeTools.includes(name)) return Promise.resolve(false);
      const key = JSON.stringify([name, input]);
      const saved = id ? decisions.get(id) : undefined;
      if (saved) return saved.key === key ? saved.result : Promise.resolve(false);
      const result = context.authorize({ tool: name, input, effect: nativeEffect(name) });
      if (id) decisions.set(id, { key, result });
      return result;
    };
    const options: Options = {
      cwd: context.workspace,
      ...(context.model === undefined ? {} : { model: context.model }),
      env: {
        ...this.options.env,
        ...(context.llm ? externalModelEnv(context.llm) : {}),
        CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
        CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE: '1',
        CODEBUDDY_PROMPT_SUGGESTION_DISABLED: '1',
        CODEBUDDY_FIRST_RUN_MCP_PREWAIT_TIMEOUT_MS: '30000',
        CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
        ...(context.maxOutputTokens
          ? { CODEBUDDY_CODE_MAX_OUTPUT_TOKENS: String(context.maxOutputTokens) }
          : {}),
        // Without these, CODEBUDDY.md of the config directory and parent folders reaches the prompt.
        ...(textOnly
          ? {
              CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: '1',
              CODEBUDDY_DISABLE_PARENT_MEMORY: '1',
              CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
            }
          : {}),
      },
      ...(this.options.pathToCodebuddyCode
        ? { pathToCodebuddyCode: this.options.pathToCodebuddyCode }
        : {}),
      ...(context.options.effort
        ? { effort: context.options.effort as NonNullable<Options['effort']> }
        : {}),
      systemPrompt: textOnly ? context.agent.instructions : { append: context.agent.instructions },
      tools: [
        ...context.tools.map((tool) => `mcp__anyagent__${tool.name}`),
        ...(context.agent.builtins ? nativeTools : []),
      ],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: bridge
        ? {
            anyagent: {
              type: 'http',
              url: bridge.url,
              headers: { Authorization: `Bearer ${bridge.token}` },
              // CLI supports these fields; SDK declarations currently omit them.
              ...{ defer_loading: false, alwaysLoad: true },
            },
          }
        : {},
      includePartialMessages: true,
      maxTurns: context.agent.maxSteps ?? 20,
      permissionMode: 'default',
      hooks: {
        PreToolUse: [
          {
            timeout: 3_600_000,
            hooks: [
              async (input) => {
                if (input.hook_event_name !== 'PreToolUse') return {};
                if (
                  !textOnly &&
                  (ownedMcpTool(input.tool_name) || input.tool_name === 'AskUserQuestion')
                )
                  return {};
                const allowed =
                  !textOnly &&
                  (await authorize(input.tool_name, input.tool_input, input.tool_use_id));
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
      canUseTool: async (name, input, info) => {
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
        const allow = await authorize(name, input, info.toolUseID);
        return allow
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Denied by AnyAgent policy.' };
      },
    };
    let session: ReturnType<CodeBuddyModule['unstable_v2_createSession']> | undefined;
    const cancel = () => {
      session?.close();
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    if (context.signal.aborted) cancel();
    const tools = new Map<string, string>();
    try {
      context.signal.throwIfAborted();
      const savedId = string(context.state.sessionId);
      session = savedId
        ? sdk.unstable_v2_resumeSession(savedId, options)
        : sdk.unstable_v2_createSession(options);
      await abortable(session.send(context.prompt), context.signal);
      for await (const message of session.stream()) {
        if ('session_id' in message && typeof message.session_id === 'string')
          context.setState({ sessionId: message.session_id });
        if (message.type === 'stream_event' && !message.parent_tool_use_id) {
          const event = object(message.event);
          const delta = object(event.delta);
          if (event.type === 'content_block_delta' && delta.type === 'text_delta')
            context.emit({ type: 'message.delta', text: string(delta.text) });
        }
        // The init message lists the whole tool catalog even when `tools` is empty.
        if (
          textOnly &&
          message.type === 'system' &&
          message.subtype === 'init' &&
          message.mcp_servers?.length
        )
          throw new AnyAgentError(
            'UNEXPECTED_TOOLS',
            'CodeBuddy connected MCP servers in a text-only session.',
          );
        if (message.type === 'assistant') {
          const parts = message.message.content;
          if (textOnly && parts.some((p) => p.type === 'tool_use'))
            throw new AnyAgentError(
              'UNEXPECTED_TOOLS',
              'CodeBuddy requested a tool in a text-only session.',
            );
          if (!message.parent_tool_use_id && message.message.model)
            reportedModel = message.message.model;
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
          if (message.subtype !== 'success' || message.is_error)
            throw new AnyAgentError(
              'BACKEND_FAILED',
              (message.subtype === 'success' ? message.result : message.errors?.join('\n')) ||
                `CodeBuddy ${message.subtype}.`,
            );
          output = message.result;
          const turn = turnUsage(message) ?? message.usage;
          usage = {
            inputTokens:
              turn.input_tokens +
              (turn.cache_read_input_tokens ?? 0) +
              (turn.cache_creation_input_tokens ?? 0),
            outputTokens: turn.output_tokens,
          };
          usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
          context.emit({ type: 'usage.updated', usage });
          context.emit({ type: 'message.completed', text: output });
        }
      }
      context.signal.throwIfAborted();
      if (!gotResult)
        throw new AnyAgentError('INCOMPLETE_RESPONSE', 'CodeBuddy stream ended without a result.');
      return { output, usage, reportedModel };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      session?.close();
      await bridge?.close();
    }
  }
}

type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/** A resumed session's `result.usage` totals every turn so far; this metadata covers one turn. */
function turnUsage(message: { _meta?: unknown }): TokenUsage | undefined {
  const turn = object(object(message._meta)['codebuddy.ai/turnUsage']);
  const usage = object(object(turn.total).usage);
  return turn.scope === 'turn' &&
    typeof usage.input_tokens === 'number' &&
    typeof usage.output_tokens === 'number'
    ? (usage as TokenUsage)
    : undefined;
}

// Explicit undefined values matter: CodeBuddy merges options.env over process.env.
function externalModelEnv(service: NonNullable<AdapterContext['llm']>): NodeJS.ProcessEnv {
  return {
    CODEBUDDY_AUTH_TOKEN: undefined,
    ACC_PRODUCT_CONFIG: undefined,
    ACC_PRODUCT_CONFIG_V2: undefined,
    ACC_PRODUCT_CONFIG_V3: undefined,
    ACC_PRODUCT_CONFIG_PATH: undefined,
    CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '1',
    CODEBUDDY_CUSTOM_HEADERS: undefined,
    CODEBUDDY_INTERNET_ENVIRONMENT: undefined,
    CODEBUDDY_API_KEY: service.apiKey,
    CODEBUDDY_BASE_URL: service.baseURL,
    CODEBUDDY_MODEL: service.model,
    CODEBUDDY_BIG_SLOW_MODEL: service.model,
    CODEBUDDY_SMALL_FAST_MODEL: service.model,
    CODEBUDDY_CODE_SUBAGENT_MODEL: service.model,
  };
}
