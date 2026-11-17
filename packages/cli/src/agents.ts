import {
  validateServiceBindings,
  validateServices,
  type AgentClient,
  type Services,
} from '@tracemetis/model-anyagent';
import type { Effort } from '@tracemetis/runtime';
import { AGENT_CLIENTS, STAGES, type AgentSetting, type Stage, type UserConfig } from './config.js';

/** What one stage runs on. Names only; credentials stay in `services`. */
export type AgentChoice = {
  readonly client: AgentClient;
  /** Sent to the agent; without it the agent uses its own default. */
  readonly model?: string;
  /** Model configuration the model came from. */
  readonly config?: string;
  readonly provider?: string;
  /** AnyAgent service that carries the provider; named after the model configuration. */
  readonly service?: string;
  /** Replaces the effort the pipeline asks for on each call. */
  readonly effort?: Effort;
};

export type StageAgents = Readonly<Record<Stage, AgentChoice>>;

export interface ResolvedAgents {
  readonly stages: StageAgents;
  readonly services: Services;
}

/** `model` is a model configuration name, or a model name for the agent's own login. */
export type AgentOverride = {
  readonly client?: string | undefined;
  readonly model?: string | undefined;
};
export type AgentOverrides = Partial<Record<Stage | 'default', AgentOverride>>;

export const STAGE_LABELS: Readonly<Record<Stage, string>> = {
  label: 'Group actions into goals',
  organize: 'Organize goals',
  name: 'Name goals',
  present: 'Write details',
};

/**
 * Picks each stage's agent: command-line flags for the stage, then for every stage, then the
 * stage's saved setting, then the saved default. Missing clients default to Claude.
 */
export function resolveAgents(
  config: UserConfig,
  overrides: AgentOverrides = {},
  engine: 'anyagent' | 'cli' = 'anyagent',
): ResolvedAgents {
  const services: Services = Object.create(null);
  const layers = (stage: Stage): (AgentOverride | AgentSetting | undefined)[] => [
    overrides[stage],
    overrides.default,
    config.stages[stage],
    config.agent,
  ];
  const choose = (stage: Stage): AgentChoice => {
    const all = layers(stage);
    const client = all.find((l) => l?.client)?.client ?? 'claude';
    if (!AGENT_CLIENTS.some((c) => c === client)) throw new Error('Unsupported agent ' + client);
    if (engine === 'cli' && client !== 'claude' && client !== 'codex')
      throw new Error('The agent command engine supports only claude and codex');
    const index = all.findIndex((l) => l?.model !== undefined);
    const reference = all[index]?.model;
    if (reference === undefined) return { client: client as AgentClient };
    if (!reference.trim()) throw new Error('Model names must not be empty');
    const saved = Object.hasOwn(config.models, reference) ? config.models[reference] : undefined;
    // Flags may name a model directly; saved settings must name a model configuration.
    if (!saved) {
      if (index >= 2) throw new Error('Unknown model configuration ' + reference);
      return { client: client as AgentClient, model: reference };
    }
    if (!saved.model) throw new Error(`Model configuration ${reference} has no model name`);
    const choice = {
      client: client as AgentClient,
      model: saved.model,
      config: reference,
      ...(saved.effort ? { effort: saved.effort } : {}),
    };
    if (!saved.provider) return choice;
    if (engine === 'cli') throw new Error('Model providers require the anyagent engine');
    const provider = Object.hasOwn(config.providers, saved.provider)
      ? config.providers[saved.provider]!
      : undefined;
    if (!provider) throw new Error('Unknown model provider ' + saved.provider);
    if (!provider.baseURL || !provider.apiKey)
      throw new Error(`Provider ${saved.provider} needs an address and an API key`);
    services[reference] = {
      baseURL: provider.baseURL,
      model: saved.model,
      apiKey: provider.apiKey,
      ...(provider.protocol ? { type: provider.protocol } : {}),
    };
    return { ...choice, provider: saved.provider, service: reference };
  };
  const stages = Object.fromEntries(STAGES.map((s) => [s, choose(s)])) as Record<
    Stage,
    AgentChoice
  >;
  validateServices(services);
  validateServiceBindings(
    services,
    STAGES.map((s) => stages[s]),
  );
  return { stages, services };
}

/** Service bindings without credentials, for manifests. */
export function serviceBindings(services: Services) {
  return Object.fromEntries(
    Object.entries(services).map(([name, s]) => [
      name,
      { baseURL: s.baseURL, model: s.model, type: s.type ?? null },
    ]),
  );
}
