import { access } from 'node:fs/promises';
import {
  HostError,
  type ConfigInput,
  type ConfigIssue,
  type ConfigView,
  type DiscoverModelsRequest,
  type DiscoverModelsResult,
} from '@tracemetis/web';
import { STAGE_LABELS, resolveAgents } from './agents.js';
import {
  BUDGETS,
  CONFIG_NAME,
  DEFAULT_BUDGETS,
  STAGES,
  emptyConfig,
  readConfig,
  setConfigValue,
  writeConfig,
  type ApiKeySetting,
  type UserConfig,
} from './config.js';

const options: ConfigView['options'] = {
  budgets: DEFAULT_BUDGETS,
  agents: [
    {
      id: 'claude',
      label: 'Claude',
      description:
        'Claude Code. Uses your Claude login, or a provider with the Anthropic Messages API.',
    },
    {
      id: 'codex',
      label: 'Codex',
      description: 'OpenAI Codex. Uses your Codex login, or a provider with the Responses API.',
    },
    { id: 'pi', label: 'Pi', description: 'The Pi coding agent with its own settings.' },
    { id: 'cursor', label: 'Cursor', description: 'The Cursor agent with its own settings.' },
  ],
  engines: [
    {
      id: 'anyagent',
      label: 'AnyAgent',
      description: 'Runs the agent through the AnyAgent SDK and supports model providers.',
    },
    {
      id: 'cli',
      label: 'Agent command',
      description: 'Calls the claude or codex command directly; no model providers.',
    },
  ],
  protocols: [
    {
      id: 'anthropic-compatible',
      label: 'Anthropic Messages',
      description: 'Endpoints that implement the Anthropic Messages API; works with Claude.',
    },
    {
      id: 'openai-compatible',
      label: 'OpenAI compatible',
      description: 'Endpoints that implement the OpenAI Responses API; works with Codex.',
    },
    {
      id: 'litellm',
      label: 'LiteLLM gateway',
      description: 'A LiteLLM proxy, which can serve several protocols.',
    },
  ],
  efforts: [
    { id: 'low', label: 'Low', description: 'Fastest; little deliberation.' },
    { id: 'medium', label: 'Medium', description: 'Balanced.' },
    { id: 'high', label: 'High', description: 'Most deliberate and slowest.' },
  ],
  stages: [
    {
      id: 'label',
      label: STAGE_LABELS.label,
      description: 'Reads each batch of actions and groups them into goal blocks.',
    },
    {
      id: 'organize',
      label: STAGE_LABELS.organize,
      description: 'Consolidates quiet subtrees whose structure has problems.',
    },
    {
      id: 'name',
      label: STAGE_LABELS.name,
      description: 'Writes the short names and conclusions of the blocks.',
    },
    {
      id: 'present',
      label: STAGE_LABELS.present,
      description: 'Writes the reader questions and fact cards of each block.',
    },
  ],
};

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The last four characters show which key is stored without revealing it. */
const hint = (key: string) => (key.length > 12 ? `…${key.slice(-4)}` : 'hidden');

function issues(config: UserConfig): ConfigIssue[] {
  const result: ConfigIssue[] = [];
  const used = new Set<string>();
  const reference = (field: string, name: string | undefined) => {
    if (!name) return;
    used.add(name);
    if (!Object.hasOwn(config.models, name))
      result.push({ field, message: `“${name}” is selected but not defined.` });
  };
  reference('agent.model', config.agent.model);
  for (const stage of STAGES) reference(`stages.${stage}.model`, config.stages[stage]?.model);
  const providers = new Set<string>();
  for (const [name, model] of Object.entries(config.models)) {
    if (!model.model)
      result.push({ field: `models.${name}.model`, message: `“${name}” needs a model name.` });
    if (model.provider) {
      if (!Object.hasOwn(config.providers, model.provider))
        result.push({
          field: `models.${name}.provider`,
          message: `Provider “${model.provider}” is not defined.`,
        });
      else if (used.has(name)) providers.add(model.provider);
    }
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    const missing = [!provider.baseURL && 'address', !provider.apiKey && 'API key'].filter(Boolean);
    if (missing.length && providers.has(name))
      result.push({
        field: `providers.${name}`,
        message: `“${name}” needs ${missing.join(' and ')} before an analysis can use it.`,
      });
    const key = provider.apiKey;
    if (key && typeof key === 'object' && !process.env[key.env])
      result.push({
        field: `providers.${name}.apiKey`,
        message: `The environment variable ${key.env} is not set for the TraceMetis process.`,
      });
  }
  if (!result.length)
    try {
      resolveAgents(config, {}, config.engine ?? 'anyagent');
    } catch (error) {
      result.push({ field: 'agents', message: (error as Error).message });
    }
  return result;
}

export async function configView(path: string): Promise<ConfigView> {
  const config = await readConfig(path);
  return {
    path,
    exists: await exists(path),
    ...(config.engine ? { engine: config.engine } : {}),
    ...(config.prefill ? { prefill: config.prefill } : {}),
    agent: { ...config.agent },
    stages: Object.fromEntries(
      STAGES.flatMap((s) => (config.stages[s] ? [[s, { ...config.stages[s] }]] : [])),
    ),
    providers: Object.entries(config.providers).map(([name, p]) => ({
      name,
      ...(p.protocol ? { protocol: p.protocol } : {}),
      ...(p.baseURL ? { baseURL: p.baseURL } : {}),
      apiKey:
        p.apiKey === undefined
          ? { kind: 'none' as const }
          : typeof p.apiKey === 'string'
            ? { kind: 'stored' as const, hint: hint(p.apiKey) }
            : { kind: 'env' as const, name: p.apiKey.env, present: !!process.env[p.apiKey.env] },
    })),
    models: Object.entries(config.models).map(([name, m]) => ({ name, ...m })),
    budgets: Object.fromEntries(
      BUDGETS.flatMap((b) => (config.budgets[b] ? [[b, { ...config.budgets[b] }]] : [])),
    ),
    issues: issues(config),
    options,
  };
}

const apply = (config: UserConfig, key: string, value: unknown) => {
  try {
    setConfigValue(config, key, value);
  } catch (error) {
    throw new HostError(`${key}: ${(error as Error).message}`);
  }
};

const unique = (kind: string, names: Set<string>, name: unknown): string => {
  if (typeof name !== 'string' || !CONFIG_NAME.test(name))
    throw new HostError(
      `${kind} names start with a letter and use letters, digits, - or _: ${String(name)}`,
    );
  if (names.has(name)) throw new HostError(`${kind} names must be unique: ${name}`);
  names.add(name);
  return name;
};

/** Replaces the whole file from the editor's form, keeping stored keys it was asked to keep. */
export async function saveConfigView(path: string, input: ConfigInput): Promise<ConfigView> {
  if (
    !input ||
    typeof input !== 'object' ||
    !Array.isArray(input.providers) ||
    !Array.isArray(input.models)
  )
    throw new HostError('Expected a configuration with providers and models lists');
  await writeConfig(path, (old) => {
    const config = emptyConfig();
    if (input.budgets === undefined) config.budgets = old.budgets;
    else if (!input.budgets || typeof input.budgets !== 'object')
      throw new HostError('budgets: expected an object of limits');
    else
      for (const [name, fields] of Object.entries(input.budgets))
        for (const [field, value] of Object.entries(fields ?? {}))
          apply(config, `budget.${name}.${field}`, value);
    if (input.engine) apply(config, 'engine', input.engine);
    if (input.prefill) apply(config, 'prefill', input.prefill);
    const providers = new Set<string>();
    for (const provider of input.providers) {
      const name = unique('Provider', providers, provider?.name);
      const prefix = `provider.${name}.`;
      if (provider.protocol) apply(config, prefix + 'protocol', provider.protocol);
      if (provider.baseURL) apply(config, prefix + 'baseURL', provider.baseURL);
      const key = provider.apiKey;
      switch (key?.kind) {
        case 'env':
          apply(config, prefix + 'apiKeyEnv', key.name);
          break;
        case 'value':
          apply(config, prefix + 'apiKey', key.value);
          break;
        case 'keep': {
          const previous = old.providers[provider.previousName ?? name]?.apiKey;
          if (previous !== undefined)
            (config.providers[name] ??= {}).apiKey =
              typeof previous === 'string' ? previous : { env: previous.env };
          break;
        }
        case 'none':
          break;
        default:
          throw new HostError(`${prefix}apiKey: unknown key setting`);
      }
      config.providers[name] ??= {};
    }
    const models = new Set<string>();
    for (const model of input.models) {
      const name = unique('Model', models, model?.name);
      const prefix = `model.${name}.`;
      if (model.provider) {
        if (!providers.has(model.provider))
          throw new HostError(`${prefix}provider: “${model.provider}” is not one of the providers`);
        apply(config, prefix + 'provider', model.provider);
      }
      if (model.model) apply(config, prefix + 'model', model.model);
      if (model.effort) apply(config, prefix + 'effort', model.effort);
      config.models[name] ??= {};
    }
    const agent = (prefix: string, setting: ConfigInput['agent'] | undefined) => {
      if (setting?.client) apply(config, prefix + 'client', setting.client);
      if (setting?.model) {
        if (!models.has(setting.model))
          throw new HostError(`${prefix}model: “${setting.model}” is not one of the models`);
        apply(config, prefix + 'model', setting.model);
      }
    };
    agent('agent.', input.agent);
    for (const stage of STAGES) agent(`stage.${stage}.`, input.stages?.[stage]);
    return config;
  });
  return configView(path);
}

const DISCOVERY_TIMEOUT_MS = 15_000;

function modelNames(body: unknown): string[] | undefined {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object'
      ? ((body as { data?: unknown }).data ?? (body as { models?: unknown }).models)
      : undefined;
  if (!Array.isArray(list)) return undefined;
  const names = list.flatMap((item: unknown) => {
    if (typeof item === 'string') return [item];
    if (item && typeof item === 'object') {
      const { id, name } = item as { id?: unknown; name?: unknown };
      if (typeof id === 'string') return [id];
      if (typeof name === 'string') return [name];
    }
    return [];
  });
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/**
 * Lists the models of a provider form. Anthropic endpoints are asked for `/v1/models` with
 * `x-api-key`; OpenAI-compatible ones and LiteLLM for `/models` with a bearer token, with and
 * without `/v1`. Error messages name the address, never the key.
 */
export async function discoverModels(
  path: string,
  request: DiscoverModelsRequest,
  fetcher: typeof fetch = fetch,
): Promise<DiscoverModelsResult> {
  const provider = request?.provider;
  if (!provider || typeof provider !== 'object') throw new HostError('Expected a provider');
  const scratch = emptyConfig();
  const prefix = 'provider.discover.';
  if (!provider.baseURL) throw new HostError('Enter the provider address first');
  apply(scratch, prefix + 'baseURL', provider.baseURL);
  if (provider.protocol) apply(scratch, prefix + 'protocol', provider.protocol);
  let key: ApiKeySetting | undefined;
  switch (provider.apiKey?.kind) {
    case 'value':
      key = provider.apiKey.value;
      break;
    case 'env':
      key = { env: provider.apiKey.name };
      break;
    case 'keep':
      key = (await readConfig(path)).providers[provider.previousName ?? provider.name]?.apiKey;
      break;
  }
  let secret = typeof key === 'string' ? key : key ? process.env[key.env] : undefined;
  if (key && typeof key === 'object' && !secret)
    throw new HostError(`The environment variable ${key.env} is not set`);
  secret = secret?.trim();
  const base = scratch.providers.discover!.baseURL!.replace(/\/+$/, '');
  const anthropic = scratch.providers.discover!.protocol === 'anthropic-compatible';
  const versioned = /\/v\d+$/.test(base);
  const urls = anthropic
    ? [`${versioned ? base : base + '/v1'}/models?limit=1000`]
    : versioned
      ? [`${base}/models`]
      : [`${base}/v1/models`, `${base}/models`];
  const headers: Record<string, string> = { accept: 'application/json' };
  if (anthropic) {
    headers['anthropic-version'] = '2023-06-01';
    if (secret) headers['x-api-key'] = secret;
  } else if (secret) headers.authorization = `Bearer ${secret}`;
  let failure = 'The provider does not list its models';
  for (const url of urls) {
    const shown = url.replace(/\?.*$/, '');
    let response: Response;
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch (error) {
      failure =
        (error as Error).name === 'TimeoutError'
          ? `${shown} did not answer within ${DISCOVERY_TIMEOUT_MS / 1000} seconds`
          : `Could not reach ${shown}`;
      continue;
    }
    if (!response.ok) {
      failure =
        response.status === 401 || response.status === 403
          ? `${shown} rejected the API key (HTTP ${response.status})`
          : `${shown} answered HTTP ${response.status}`;
      continue;
    }
    const names = modelNames(await response.json().catch(() => undefined));
    if (names?.length) return { models: names };
    failure = `${shown} returned no model list`;
  }
  throw new HostError(failure + '. Type the model name instead.');
}
