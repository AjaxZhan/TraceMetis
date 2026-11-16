import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AnyAgent,
  ClaudeAdapter,
  CodexAdapter,
  CursorAdapter,
  PiAdapter,
  FileSessionStore,
  type AgentAdapter,
  type AgentSession,
  type LlmServiceConfig,
} from '@chao-peng/anyagent';
import type {
  ModelConversation,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  RunContext,
} from '@tracemetis/core';

export type AgentClient = 'claude' | 'codex' | 'pi' | 'cursor';
export type Services = Record<string, LlmServiceConfig>;

/** The SDK validates URLs, service names and compatible protocols before opening a session. */
export function parseServices(json: string): Services {
  const services = JSON.parse(json) as Services;
  if (!services || typeof services !== 'object' || Array.isArray(services))
    throw new Error('Expected a JSON object of named LLM services');
  for (const service of Object.values(services)) {
    if (!service || typeof service.apiKey !== 'object' || !service.apiKey?.env)
      throw new Error('Use an environment variable reference in apiKey.env');
  }
  validateServices(services);
  return services;
}

/** Apply the SDK's complete endpoint schema to a selected service. */
export function validateServices(services: Services): void {
  new AnyAgent({ adapters: [], services });
}

export interface AgentCall {
  client: AgentClient;
  sessionId: string;
  runId: string;
  nativeSessionId?: string;
  requestedModel: string;
  reportedModel?: string;
  identitySource: 'sdk-reported' | 'thread-model' | 'requested';
  elapsedMs: number;
  status: 'completed' | 'failed' | 'cancelled';
  continued: boolean;
  inputTokens?: number;
  outputTokens?: number;
}

export interface ProviderOptions {
  /** Root for durable agent state; defaults to ~/.tracemetis. */
  stateDirectory?: string;
  /** Continue a saved labeler with the same backend, model, service and instructions. */
  resumeSessionId?: string;
  client: AgentClient;
  role: 'labeler' | 'reviewer';
  services?: Services;
  service?: string;
  adapter?: AgentAdapter;
  onStart?: (request: ModelRequest, prompt: string) => Promise<void>;
  onResult?: (call: AgentCall, output: string, request: ModelRequest) => Promise<void>;
}

interface Session {
  agent: AgentSession;
}

/** Owns one batch. A revision continues its labeler. Every review starts an independent thread. */
export class AnyAgentModelProvider implements ModelProvider {
  private labeler?: Session;
  private busy = false;
  private readonly conversations = new Set<ModelConversation>();

  private resumeId: string | undefined;

  constructor(private readonly options: ProviderOptions) {
    if (options.resumeSessionId && options.role !== 'labeler')
      throw new Error(
        'Only labeler sessions can be resumed; reviews require an independent session',
      );
    this.resumeId = options.resumeSessionId;
  }

  private async open(model: string, instructions: string): Promise<Session> {
    const { client, role, service, services, adapter } = this.options;
    const root = resolve(
      this.options.stateDirectory ?? join(homedir(), '.tracemetis'),
      'agents',
      client,
    );
    const native = join(root, 'native');
    const workspaces = join(root, 'workspaces');
    await mkdir(native, { recursive: true, mode: 0o700 });
    await mkdir(workspaces, { recursive: true, mode: 0o700 });
    const adapters = {
      claude: () => new ClaudeAdapter({ env: { CLAUDE_CONFIG_DIR: native } }),
      codex: () => new CodexAdapter({ env: { ...process.env, CODEX_HOME: native } }),
      pi: () => new PiAdapter({ agentDir: native }),
      cursor: () => new CursorAdapter({ stateRoot: native }),
    };
    const runtime = new AnyAgent({
      adapters: [adapter ?? adapters[client]()],
      store: new FileSessionStore(join(root, 'sessions')),
      ...(services ? { services } : {}),
    });
    const definition = { name: role, instructions, textOnly: true };
    if (this.resumeId) {
      const agent = await runtime.resumeSession(this.resumeId, definition);
      if (
        agent.snapshot.options.backend !== client ||
        agent.snapshot.options.model !== model ||
        agent.snapshot.options.llm !== service
      ) {
        await agent.close();
        throw new Error('Resume requires the same backend, model and service');
      }
      this.resumeId = undefined;
      return { agent };
    }
    const workspace = await mkdtemp(join(workspaces, role + '-'));
    try {
      const agent = await runtime.createSession(definition, {
        backend: client,
        model,
        workspace,
        policy: { mode: 'deny' },
        requiredCapabilities: ['textOnly', 'resume', 'cancellation'],
        ...(service ? { llm: service } : {}),
      });
      return { agent };
    } catch (error) {
      await rm(workspace, { recursive: true, force: true });
      throw error;
    }
  }

  private async release(session: Session) {
    await session.agent.close();
  }

  async close(): Promise<void> {
    await Promise.all([...this.conversations].map((c) => c.close()));
    if (this.labeler) {
      const current = this.labeler;
      delete this.labeler;
      await this.release(current);
    }
  }

  async openConversation(context: RunContext): Promise<ModelConversation> {
    context.signal.throwIfAborted();
    // A child owns its native session. Different nodes never share a labeler history.
    const options = { ...this.options };
    delete options.resumeSessionId;
    const child = new AnyAgentModelProvider({ ...options, role: 'labeler' });
    const lifetime = new AbortController();
    const conversation: ModelConversation = {
      generate(request, run) {
        const signal = AbortSignal.any([context.signal, run.signal, lifetime.signal]);
        signal.throwIfAborted();
        return child.generate(request, { ...run, signal });
      },
      close: async () => {
        lifetime.abort();
        await child.close();
        this.conversations.delete(conversation);
      },
    };
    this.conversations.add(conversation);
    return conversation;
  }

  async generate(request: ModelRequest, context: RunContext): Promise<ModelResponse> {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(1_200_000)]);
    signal.throwIfAborted();
    if (this.busy) throw new Error('Overlapping calls on one batch provider');
    const { client, role } = this.options;
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const messages = request.messages.filter((m) => m.role !== 'system');
    if (
      !request.model ||
      !system ||
      messages.at(-1)?.role !== 'user' ||
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1
    )
      throw new Error('Invalid Agent SDK request');
    if (
      this.labeler &&
      (this.labeler.agent.agent.instructions !== system ||
        this.labeler.agent.snapshot.options.model !== request.model)
    )
      throw new Error('Labeler model or instructions changed within a batch');
    const continued = !!this.labeler || !!this.resumeId;
    // JSON repairs already include the last assistant reply and its correction instruction.
    const lastAssistant = messages.at(-2);
    const previous = this.labeler?.agent.snapshot.messages.at(-1);
    const prompt =
      continued &&
      lastAssistant?.role === 'assistant' &&
      previous?.role === 'assistant' &&
      previous.text === lastAssistant.content
        ? messages.at(-1)!.content
        : messages
            .map((m) => (messages.length === 1 ? m.content : m.role + ':\n' + m.content))
            .join('\n\n');
    this.busy = true;
    let current: Session | undefined;
    let keep = false;
    try {
      await this.options.onStart?.(request, prompt);
      current = this.labeler ?? (await this.open(request.model, system));
      signal.throwIfAborted();
      const started = Date.now();
      const run = current.agent.start(prompt, { maxOutputTokens: request.maxOutputTokens });
      const cancel = () => {
        run.cancel();
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const result = await run.result().finally(() => signal.removeEventListener('abort', cancel));
      const { inputTokens, outputTokens } = result.usage ?? {};
      const validUsage = [inputTokens, outputTokens].every(
        (v) => Number.isSafeInteger(v) && v! >= 0,
      );
      const nativeId = current.agent.snapshot.state[client === 'codex' ? 'threadId' : 'sessionId'];
      const call: AgentCall = {
        client,
        sessionId: result.sessionId,
        runId: result.runId,
        elapsedMs: Date.now() - started,
        continued,
        status: result.status === 'completed' && !validUsage ? 'failed' : result.status,
        requestedModel: request.model,
        ...(result.reportedModel ? { reportedModel: result.reportedModel } : {}),
        identitySource: result.reportedModel
          ? client === 'codex'
            ? 'thread-model'
            : 'sdk-reported'
          : 'requested',
        ...(typeof nativeId === 'string' ? { nativeSessionId: nativeId } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      };
      // Backend diagnostics can include transport secrets. Only normalized metadata is journaled.
      await this.options.onResult?.(
        call,
        call.status === 'completed' ? result.output : '',
        request,
      );
      signal.throwIfAborted();
      if (result.status !== 'completed')
        throw new Error(client + ' SDK run ' + result.status + ' (' + run.id + ')');
      if (!validUsage) throw new Error(client + ' SDK omitted valid token usage');
      keep = role === 'labeler';
      if (keep) this.labeler = current;
      return {
        model: result.reportedModel ?? request.model,
        content: result.output,
        inputTokens: inputTokens!,
        outputTokens: outputTokens!,
        conversationId: result.sessionId,
        invocationId: result.runId,
      };
    } finally {
      try {
        if (current && !keep) {
          delete this.labeler;
          await this.release(current);
        }
      } finally {
        this.busy = false;
      }
    }
  }
}
