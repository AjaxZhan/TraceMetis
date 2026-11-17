import {
  validateServiceBindings,
  validateServices,
  type AgentClient,
  type Services,
} from '@tracemetis/model-anyagent';
import type { Effort } from '@tracemetis/runtime';
import {
  AGENT_CLIENTS,
  EFFORTS,
  STAGES,
  type AgentSetting,
  type Stage,
  type UserConfig,
} from './config.js';

/** What one stage runs on. Names only; credentials stay in `services`. */
export type AgentChoice = {
  readonly client: AgentClient;
  /** Sent to the agent; without it the agent uses its own default. */
  readonly model?: string;
  readonly provider?: string;
  /** AnyAgent service that carries the provider and model; named after the provider. */
  readonly service?: string;
  /** Replaces the effort the pipeline asks for on each call. */
  readonly effort?: Effort;
};

export type StageAgents = Readonly<Record<Stage, AgentChoice>>;

export interface ResolvedAgents {
  readonly stages: StageAgents;
  readonly services: Services;
}

/** Command-line choices; a model without a provider is served by the agent's own login. */
export type AgentOverride = {
  readonly client?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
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
 * stage's saved setting, then the saved default. Missing clients default to Claude. A provider
 * and model are taken together from the first layer that sets either, so a stage that names a
 * model alone runs it on the agent's own login; the effort is chosen on its own.
 */
export function resolveAgents(
  config: UserConfig,
  overrides: AgentOverrides = {},
  engine: 'anyagent' | 'cli' = 'anyagent',
): ResolvedAgents {
  const services: Services = Object.create(null);
  /** Service names by provider and model, so stages that share both share a service. */
  const named = new Map<string, string>();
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
    const effort = all.find((l) => l?.effort)?.effort;
    if (effort !== undefined && !EFFORTS.some((e) => e === effort))
      throw new Error('effort must be ' + EFFORTS.join(', '));
    const binding = all.find((l) => l?.model !== undefined || l?.provider !== undefined);
    const model = binding?.model;
    if (model !== undefined && (!model.trim() || /[\r\n\0]/u.test(model)))
      throw new Error('Model names must be one non-empty line');
    const choice = {
      client: client as AgentClient,
      ...(model !== undefined ? { model } : {}),
      ...(effort ? { effort: effort as Effort } : {}),
    };
    const name = binding?.provider;
    if (!name) return choice;
    if (model === undefined) throw new Error(`Provider ${name} needs a model name`);
    if (engine === 'cli') throw new Error('Model providers require the anyagent engine');
    const provider = Object.hasOwn(config.providers, name) ? config.providers[name]! : undefined;
    if (!provider) throw new Error('Unknown model provider ' + name);
    if (!provider.baseURL || !provider.apiKey)
      throw new Error(`Provider ${name} needs an address and an API key`);
    const key = name + '\0' + model;
    let service = named.get(key);
    if (!service) {
      service = name;
      for (let n = 2; Object.hasOwn(services, service); n++) service = `${name}-${n}`;
      named.set(key, service);
      services[service] = {
        baseURL: provider.baseURL,
        model,
        apiKey: provider.apiKey,
        ...(provider.protocol ? { type: provider.protocol } : {}),
      };
    }
    return { ...choice, provider: name, service };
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

type RecordedChoice = {
  readonly client: string;
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly service?: string;
};

/**
 * What a resume must match of each stage: agent, model, provider, effort and the endpoint its
 * service binds. Service names, and the model configuration older analyses recorded, may differ.
 */
export function agentIdentity(
  agents: Readonly<Record<string, RecordedChoice | null | undefined>> | undefined,
  bindings: Readonly<Record<string, unknown>> | undefined,
) {
  return Object.fromEntries(
    Object.entries(agents ?? {}).map(([stage, c]) => [
      stage,
      c
        ? {
            client: c.client,
            model: c.model ?? null,
            provider: c.provider ?? null,
            effort: c.effort ?? null,
            endpoint: c.service ? (bindings?.[c.service] ?? null) : null,
          }
        : null,
    ]),
  );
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
