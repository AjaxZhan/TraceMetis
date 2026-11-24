export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type JsonSchema = Record<string, unknown>;
export type Effect = 'read' | 'write' | 'execute';
export type BackendId =
  'native' | 'claude' | 'cursor' | 'codex' | 'pi' | 'codebuddy' | (string & {});

export type LlmProtocol = 'chat-completions' | 'responses' | 'anthropic-messages';
export interface LlmServiceConfig {
  /** LiteLLM exposes all three protocols; other services must expose their selected protocol. */
  type?: 'openai-compatible' | 'anthropic-compatible' | 'litellm';
  baseURL: string;
  model: string;
  /** Runtime-only secret. Use an environment reference for config files and resumed sessions. */
  apiKey: string | { env: string };
}
export interface ResolvedLlmService {
  id: string;
  type: NonNullable<LlmServiceConfig['type']>;
  protocol: LlmProtocol;
  baseURL: string;
  model: string;
  apiKey: string;
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}
export interface ToolContext {
  signal: AbortSignal;
  workspace: string;
  sessionId: string;
  runId: string;
}
export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  effect: Effect;
  execute(input: unknown, context: ToolContext): Promise<ToolResult>;
}
export type McpServerConfig = {
  name: string;
  /** Conservative by default; override only for servers you trust. */
  effect?: Effect;
  timeoutMs?: number;
} & (
  | {
      transport: 'stdio';
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      envFrom?: string[];
    }
  | {
      transport: 'http';
      url: string;
      /** Map HTTP header names to environment variable names. */
      headersFromEnv?: Record<string, string>;
    }
);

export interface PermissionPolicy {
  mode: 'ask' | 'allow' | 'deny';
  /** Exact canonical tool names, with deny taking precedence. */
  allowTools?: string[];
  denyTools?: string[];
}
export interface AgentDefinition {
  name: string;
  instructions: string;
  /** Unattended analysis, limited to explicitly provided text. */
  textOnly?: boolean;
  tools?: Tool[];
  mcpServers?: McpServerConfig[];
  /** Opt into native work tools. Some harnesses retain native read capabilities; see backend contracts. */
  builtins?: boolean;
  /** Native loop iterations / Claude and CodeBuddy maxTurns. Other adapters reject this option. */
  maxSteps?: number;
}
export interface BackendOptions {
  model?: string | undefined;
  /** Named LLM service registered on the runtime. Omit to use the backend's existing authentication. */
  llm?: string | undefined;
  /** Provider-specific options; adapters must validate supported keys. */
  options?: JsonObject;
}
export interface SessionOptions extends BackendOptions {
  backend: BackendId;
  workspace?: string;
  policy?: PermissionPolicy;
  requiredCapabilities?: Array<Exclude<keyof Capabilities, 'outputLimit'>>;
}
export interface Capabilities {
  textOnly?: boolean;
  outputLimit?: 'request-and-result' | 'result';
  tools: boolean;
  mcp: boolean;
  resume: boolean;
  cancellation: boolean;
  nativeToolApproval: boolean;
  nativeTools: boolean;
  textStreaming: boolean;
  customModelEndpoint?: boolean;
}
export interface ApprovalAction {
  tool: string;
  input: unknown;
  effect: Effect;
}
export type Interaction =
  | {
      kind: 'approval';
      title: string;
      action: ApprovalAction;
    }
  | {
      kind: 'input';
      title: string;
      questions: Array<{
        id: string;
        prompt: string;
        options?: string[] | undefined;
        multiple?: boolean;
      }>;
    };
export type InteractionReply = { approved: boolean } | { answers: Record<string, string[]> };
export type RunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}
export type AdapterEvent =
  | { type: 'message.delta'; text: string }
  | { type: 'message.completed'; text: string }
  | { type: 'tool.started'; callId: string; name: string; input: unknown }
  | { type: 'tool.completed'; callId: string; name: string; result: ToolResult }
  | { type: 'usage.updated'; usage: Usage }
  | { type: 'notice'; message: string };
export type EventData =
  | AdapterEvent
  | { type: 'run.started'; prompt: string; backend: string }
  | { type: 'interaction.requested'; requestId: string; interaction: Interaction }
  | { type: 'interaction.resolved'; requestId: string }
  | { type: 'run.completed'; output: string }
  | { type: 'run.failed'; error: string }
  | { type: 'run.cancelled'; output: string };
export type AgentEvent = EventData & {
  version: 1;
  id: string;
  sequence: number;
  timestamp: string;
  sessionId: string;
  runId: string;
};
export interface RunResult {
  sessionId: string;
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  output: string;
  error?: string;
  usage?: Usage | undefined;
  requestedModel?: string | undefined;
  reportedModel?: string | undefined;
}
export interface RunOptions {
  /** Includes a result-time check with mandatory reported usage. */
  maxOutputTokens?: number | undefined;
}
export interface AdapterContext extends ToolContext, RunOptions {
  agent: AgentDefinition;
  model?: string | undefined;
  /** Resolved per-run connection; never serialize this object into state or events. */
  llm?: ResolvedLlmService | undefined;
  options: JsonObject;
  policy: PermissionPolicy;
  state: JsonObject;
  tools: Tool[];
  prompt: string;
  emit(event: AdapterEvent): void;
  authorize(action: ApprovalAction): Promise<boolean>;
  interact(interaction: Interaction): Promise<InteractionReply>;
  callTool(name: string, input: unknown, callId?: string): Promise<ToolResult>;
  /** Persistable session state, including continuation keys but no vendor credentials or per-run bearer tokens. */
  setState(state: JsonObject): void;
}
/** A model the backend's own login offers; `id` is what `model` accepts. */
export interface ModelChoice {
  id: string;
  name?: string;
  description?: string;
  /** The model the backend uses when none is named. */
  isDefault?: boolean;
}
export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: Capabilities;
  readonly llmProtocols?: readonly LlmProtocol[];
  validate?(agent: AgentDefinition, options: SessionOptions): void;
  /** Lists the models of the backend's own login without starting a turn. */
  listModels?(signal: AbortSignal): Promise<ModelChoice[]>;
  run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }>;
}
export interface SessionSnapshot {
  version: 1;
  id: string;
  agentName: string;
  definitionHash: string;
  /** Non-secret endpoint binding: key rotation is allowed, changing endpoints requires a new session. */
  llmServiceHash?: string;
  options: SessionOptions & { workspace: string; policy: PermissionPolicy };
  createdAt: string;
  updatedAt: string;
  state: JsonObject;
  messages: Array<{ role: 'user' | 'assistant'; text: string; runId: string }>;
  lastRun?: { id: string; status: RunStatus | 'interrupted' };
}
export interface SessionStore {
  save(snapshot: SessionSnapshot): Promise<void>;
  load(id: string): Promise<SessionSnapshot | undefined>;
  list(): Promise<SessionSnapshot[]>;
  append(event: AgentEvent): Promise<void>;
  events(id: string): Promise<AgentEvent[]>;
}
