import { createHash } from 'node:crypto';
import { AnyAgentError } from './errors.js';
import type { AgentAdapter, LlmProtocol, LlmServiceConfig, ResolvedLlmService } from './types.js';

const protocols: Record<NonNullable<LlmServiceConfig['type']>, readonly LlmProtocol[]> = {
  'openai-compatible': ['chat-completions', 'responses'],
  'anthropic-compatible': ['anthropic-messages'],
  litellm: ['chat-completions', 'responses', 'anthropic-messages'],
};

/** Credentials live here, outside persisted session options and the public Web API. */
export class LlmServices {
  private configs = new Map<
    string,
    LlmServiceConfig & { type: NonNullable<LlmServiceConfig['type']> }
  >();
  constructor(configs: Record<string, LlmServiceConfig> = {}) {
    for (const [id, original] of Object.entries(configs)) {
      const config = structuredClone(original);
      const invalid = () =>
        new AnyAgentError(
          'INVALID_LLM_SERVICE',
          `Invalid LLM service ${id}. Check type, baseURL, model and apiKey.`,
        );
      if (!/^[a-zA-Z][\w-]{0,63}$/.test(id) || !config || typeof config !== 'object')
        throw invalid();
      if (Object.keys(config).some((key) => !['type', 'baseURL', 'model', 'apiKey'].includes(key)))
        throw invalid();
      const type = config.type ?? 'openai-compatible';
      if (
        !Object.hasOwn(protocols, type) ||
        typeof config.model !== 'string' ||
        !config.model.trim()
      )
        throw invalid();
      let url: URL;
      try {
        url = new URL(config.baseURL);
      } catch {
        throw invalid();
      }
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw invalid();
      const key = config.apiKey;
      if (
        !(typeof key === 'string' && key.trim()) &&
        !(
          key &&
          typeof key === 'object' &&
          Object.keys(key).length === 1 &&
          typeof key.env === 'string' &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(key.env)
        )
      )
        throw invalid();
      this.configs.set(id, { ...config, type, baseURL: url.href.replace(/\/+$/, '') });
    }
  }
  list(adapters: Iterable<AgentAdapter>) {
    const all = [...adapters];
    return [...this.configs].map(([id, { type, baseURL, model }]) => ({
      id,
      type,
      baseURL,
      model,
      backends: all
        .filter((a) => a.llmProtocols?.some((p) => protocols[type].includes(p)))
        .map((a) => a.id),
    }));
  }
  binding(id: string, adapter: AgentAdapter) {
    const config = this.configs.get(id);
    if (!config)
      throw new AnyAgentError(
        'UNKNOWN_LLM_SERVICE',
        `Configure LLM service "${id}" on the runtime before creating or resuming this session.`,
      );
    const protocol = adapter.llmProtocols?.find((p) => protocols[config.type].includes(p));
    if (!protocol)
      throw new AnyAgentError(
        'UNSUPPORTED_LLM_SERVICE',
        `${adapter.id} cannot use LLM service "${id}" (${config.type}). ` +
          (adapter.id === 'cursor'
            ? 'Cursor Agent SDK requires Cursor authentication; use native, Claude, Codex, Pi or CodeBuddy with a compatible endpoint.'
            : `Supported protocols: ${adapter.llmProtocols?.join(', ') || 'none'}.`),
      );
    let baseURL = config.baseURL;
    if (config.type === 'litellm') {
      const root = baseURL.replace(/\/v1$/, '');
      baseURL = protocol === 'anthropic-messages' ? root : `${root}/v1`;
    }
    const metadata = { id, type: config.type, protocol, baseURL };
    return {
      ...metadata,
      model: config.model,
      hash: createHash('sha256').update(JSON.stringify(metadata)).digest('hex'),
    };
  }
  resolve(id: string, adapter: AgentAdapter, model?: string): ResolvedLlmService {
    const { type, protocol, baseURL, model: serviceModel } = this.binding(id, adapter);
    const key = this.configs.get(id)!.apiKey;
    const apiKey = typeof key === 'string' ? key : process.env[key.env];
    if (!apiKey?.trim())
      throw new AnyAgentError(
        'MISSING_API_KEY',
        `LLM service "${id}" needs environment variable ${typeof key === 'string' ? '(configured key)' : key.env}.`,
      );
    return { id, type, protocol, baseURL, model: model ?? serviceModel, apiKey };
  }
}

export function redactLlmError(message: string, service?: ResolvedLlmService): string {
  return service ? message.split(service.apiKey).join('[REDACTED]') : message;
}
