import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AgentRun } from './run.js';
import { ToolRegistry } from './tools.js';
import { MemorySessionStore } from './store.js';
import { defineAgent, definitionHash } from './definition.js';
import { AnyAgentError, errorMessage } from './errors.js';
import { LlmServices, redactLlmError } from './llm.js';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ApprovalAction,
  RunResult,
  RunOptions,
  SessionOptions,
  SessionSnapshot,
  SessionStore,
  LlmServiceConfig,
  ResolvedLlmService,
} from './types.js';

export class AnyAgent {
  private adapters = new Map<string, AgentAdapter>();
  private sessions = new Map<string, AgentSession>();
  readonly store: SessionStore;
  private services: LlmServices;
  constructor(options: {
    adapters: AgentAdapter[];
    store?: SessionStore;
    services?: Record<string, LlmServiceConfig>;
  }) {
    this.store = options.store ?? new MemorySessionStore();
    this.services = new LlmServices(options.services);
    for (const adapter of options.adapters) {
      if (this.adapters.has(adapter.id))
        throw new AnyAgentError('DUPLICATE_BACKEND', `Duplicate backend: ${adapter.id}`);
      this.adapters.set(adapter.id, adapter);
    }
  }
  backends(): Array<{ id: string; capabilities: AgentAdapter['capabilities'] }> {
    return [...this.adapters.values()].map(({ id, capabilities }) => ({ id, capabilities }));
  }
  modelServices() {
    return this.services.list(this.adapters.values());
  }
  private validate(agent: AgentDefinition, options: SessionOptions): AgentAdapter {
    const adapter = this.adapters.get(options.backend);
    if (!adapter)
      throw new AnyAgentError('UNKNOWN_BACKEND', `Backend ${options.backend} is not registered.`);
    for (const key of options.requiredCapabilities ?? []) {
      if (!adapter.capabilities[key])
        throw new AnyAgentError('UNSUPPORTED_CAPABILITY', `${adapter.id} does not support ${key}.`);
    }
    if (
      agent.textOnly &&
      (!adapter.capabilities.textOnly ||
        agent.builtins ||
        agent.tools?.length ||
        agent.mcpServers?.length)
    ) {
      throw new AnyAgentError(
        'UNSUPPORTED_CAPABILITY',
        'Text-only sessions require a compatible adapter and no tools or MCP servers.',
      );
    }
    if (agent.builtins && !adapter.capabilities.nativeTools)
      throw new AnyAgentError(
        'UNSUPPORTED_CAPABILITY',
        `${adapter.id} does not provide built-in tools; use AnyAgent workspaceTools().`,
      );
    if (options.llm !== undefined) {
      if (typeof options.llm !== 'string' || !options.llm)
        throw new AnyAgentError('INVALID_LLM_SERVICE', 'llm must be a configured service name.');
      this.services.binding(options.llm, adapter);
    }
    adapter.validate?.(agent, options);
    return adapter;
  }
  async createSession(definition: AgentDefinition, options: SessionOptions): Promise<AgentSession> {
    const agent = defineAgent(definition);
    const adapter = this.validate(agent, options);
    const binding = options.llm ? this.services.binding(options.llm, adapter) : undefined;
    const workspace = await realpath(resolve(options.workspace ?? process.cwd()));
    const snapshot: SessionSnapshot = {
      version: 1,
      id: randomUUID(),
      agentName: agent.name,
      definitionHash: definitionHash(agent),
      ...(binding ? { llmServiceHash: binding.hash } : {}),
      options: {
        ...options,
        model: options.model ?? binding?.model,
        workspace,
        policy: options.policy ?? { mode: 'ask' },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: {},
      messages: [],
    };
    await this.store.save(snapshot);
    const session = this.session(agent, adapter, snapshot);
    this.sessions.set(session.id, session);
    return session;
  }
  async resumeSession(id: string, definition: AgentDefinition): Promise<AgentSession> {
    const existing = this.sessions.get(id);
    if (existing) {
      if (existing.snapshot.definitionHash !== definitionHash(defineAgent(definition)))
        throw new AnyAgentError('DEFINITION_CHANGED', 'Resume requires the same agent definition.');
      return existing;
    }
    const snapshot = await this.store.load(id);
    if (!snapshot) throw new AnyAgentError('SESSION_NOT_FOUND', `Session ${id} was not found.`);
    const agent = defineAgent(definition);
    if (snapshot.definitionHash !== definitionHash(agent))
      throw new AnyAgentError(
        'DEFINITION_CHANGED',
        'Agent instructions, tools or MCP configuration changed. Start a new session to apply changes.',
      );
    const adapter = this.validate(agent, snapshot.options);
    if (
      snapshot.options.llm &&
      this.services.binding(snapshot.options.llm, adapter).hash !== snapshot.llmServiceHash
    )
      throw new AnyAgentError(
        'LLM_SERVICE_CHANGED',
        'The LLM endpoint or protocol changed. Start a new session; key rotation alone does not require a new session.',
      );
    if (!adapter.capabilities.resume)
      throw new AnyAgentError('UNSUPPORTED_CAPABILITY', `${adapter.id} cannot resume sessions.`);
    await realpath(snapshot.options.workspace);
    if (snapshot.lastRun?.status === 'running' || snapshot.lastRun?.status === 'waiting') {
      snapshot.lastRun.status = 'interrupted';
      await this.store.save(snapshot);
    }
    const session = this.session(agent, adapter, snapshot);
    this.sessions.set(id, session);
    return session;
  }
  private session(agent: AgentDefinition, adapter: AgentAdapter, snapshot: SessionSnapshot) {
    return new AgentSession(agent, adapter, this.store, snapshot, () =>
      snapshot.options.llm
        ? this.services.resolve(snapshot.options.llm, adapter, snapshot.options.model)
        : undefined,
    );
  }
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
  }
}

export class AgentSession {
  private active?: AgentRun | undefined;
  private closed = false;
  constructor(
    readonly agent: AgentDefinition,
    private adapter: AgentAdapter,
    private store: SessionStore,
    readonly snapshot: SessionSnapshot,
    private resolveLlm: () => ResolvedLlmService | undefined = () => undefined,
  ) {}
  get id(): string {
    return this.snapshot.id;
  }
  get currentRun(): AgentRun | undefined {
    return this.active;
  }
  start(prompt: string, options: RunOptions = {}): AgentRun {
    const { maxOutputTokens } = options;
    if (
      maxOutputTokens !== undefined &&
      (!this.adapter.capabilities.outputLimit ||
        !Number.isSafeInteger(maxOutputTokens) ||
        maxOutputTokens < 1)
    )
      throw new AnyAgentError(
        'UNSUPPORTED_LIMIT',
        'A positive output limit and a supported backend are required.',
      );
    if (this.closed) throw new AnyAgentError('SESSION_CLOSED', 'Session is closed.');
    if (!prompt.trim()) throw new AnyAgentError('EMPTY_INPUT', 'Enter a message.');
    if (this.active)
      throw new AnyAgentError('SESSION_BUSY', 'This session already has an active run.');
    let writes = Promise.resolve();
    let storageError: unknown;
    const run = new AgentRun(this.id, (event) => {
      writes = writes
        .then(() => this.store.append(event))
        .catch((error) => {
          storageError ??= error;
        });
    });
    this.active = run;
    this.snapshot.lastRun = { id: run.id, status: 'running' };
    this.snapshot.messages.push({ role: 'user', text: prompt, runId: run.id });
    run.emit({ type: 'run.started', prompt, backend: this.adapter.id });
    void (async () => {
      let registry: ToolRegistry | undefined;
      let output = '';
      let result: RunResult;
      let llm: ResolvedLlmService | undefined;
      try {
        llm = this.resolveLlm();
        const currentRegistry = new ToolRegistry(this.agent.tools);
        registry = currentRegistry;
        await this.store.save(this.snapshot);
        await registry.connect(this.agent.mcpServers ?? [], run.signal);
        const authorize = async (action: ApprovalAction): Promise<boolean> => {
          if (this.agent.textOnly) return false;
          const policy = this.snapshot.options.policy;
          if (policy.denyTools?.includes(action.tool)) return false;
          if (policy.mode === 'deny' && action.effect !== 'read') return false;
          if (policy.allowTools?.includes(action.tool)) return true;
          if (action.effect === 'read') return true;
          if (policy.mode !== 'ask') return policy.mode === 'allow';
          const answer = await run.interact({
            kind: 'approval',
            title: `Allow ${action.tool}?`,
            action,
          });
          return 'approved' in answer && answer.approved;
        };
        const context: AdapterContext = {
          signal: run.signal,
          maxOutputTokens,
          workspace: this.snapshot.options.workspace,
          sessionId: this.id,
          runId: run.id,
          agent: this.agent,
          model: this.snapshot.options.model,
          llm,
          options: this.snapshot.options.options ?? {},
          policy: this.snapshot.options.policy,
          state: structuredClone(this.snapshot.state),
          prompt,
          tools: registry.tools,
          authorize,
          interact: async (request) => {
            if (this.agent.textOnly)
              throw new AnyAgentError(
                'UNEXPECTED_INTERACTION',
                'Text-only runs cannot request user input.',
              );
            return run.interact(request);
          },
          emit: (event) => {
            if (event.type === 'message.delta') output += event.text;
            if (event.type === 'message.completed') output = event.text;
            run.emit(event);
          },
          setState: (state) => {
            this.snapshot.state = structuredClone(state);
            const checkpoint = structuredClone(this.snapshot);
            writes = writes
              .then(() => this.store.save(checkpoint))
              .catch((error) => {
                storageError ??= error;
              });
          },
          callTool: (name, input, callId) => currentRegistry.execute(name, input, context, callId),
        };
        const completed = await this.adapter.run(context);
        run.signal.throwIfAborted();
        output = completed.output;
        if (maxOutputTokens !== undefined) {
          const tokens = completed.usage?.outputTokens;
          if (
            tokens === undefined ||
            !Number.isSafeInteger(tokens) ||
            tokens < 0 ||
            tokens > maxOutputTokens
          )
            throw new AnyAgentError('OUTPUT_LIMIT', 'Missing or out-of-budget output token usage.');
        }
        result = {
          sessionId: this.id,
          runId: run.id,
          status: 'completed',
          output,
          usage: completed.usage,
          requestedModel: context.model,
          reportedModel: completed.reportedModel,
        };
      } catch (error) {
        result = {
          sessionId: this.id,
          runId: run.id,
          status: run.signal.aborted ? 'cancelled' : 'failed',
          output,
          ...(run.signal.aborted ? {} : { error: redactLlmError(errorMessage(error), llm) }),
        };
      } finally {
        await registry?.close();
      }
      this.snapshot.updatedAt = new Date().toISOString();
      if (output) this.snapshot.messages.push({ role: 'assistant', text: output, runId: run.id });
      this.snapshot.lastRun = { id: run.id, status: result.status };
      try {
        await writes;
        if (storageError) throw storageError;
        await this.store.save(this.snapshot);
      } catch (error) {
        result = {
          ...result,
          status: 'failed',
          error: `Session persistence failed: ${errorMessage(error)}`,
        };
        this.snapshot.lastRun = { id: run.id, status: 'failed' };
        try {
          await this.store.save(this.snapshot);
        } catch {
          // The run result already reports the persistence failure.
        }
      }
      this.snapshot.lastRun = { id: run.id, status: result.status };
      try {
        const terminal =
          result.status === 'completed'
            ? { type: 'run.completed' as const, output }
            : result.status === 'cancelled'
              ? { type: 'run.cancelled' as const, output }
              : { type: 'run.failed' as const, error: result.error ?? 'Run failed.' };
        await run.commitTerminal(terminal, (event) => this.store.append(event));
      } catch (error) {
        result = {
          ...result,
          status: 'failed',
          error: `Event persistence failed: ${errorMessage(error)}`,
        };
        this.snapshot.lastRun = { id: run.id, status: 'failed' };
        try {
          await this.store.save(this.snapshot);
        } catch {
          // The run result already reports the persistence failure.
        }
        run.emit({ type: 'run.failed', error: result.error! });
        await writes;
      }
      this.active = undefined;
      run.finish(result);
    })().catch((error) => {
      this.active = undefined;
      run.emit({ type: 'run.failed', error: errorMessage(error) });
      run.finish({
        sessionId: this.id,
        runId: run.id,
        status: 'failed',
        output: '',
        error: errorMessage(error),
      });
    });
    return run;
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.active) {
      const run = this.active;
      run.cancel();
      await run.result();
    }
  }
}
