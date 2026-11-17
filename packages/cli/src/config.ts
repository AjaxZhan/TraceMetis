import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Services } from '@tracemetis/model-anyagent';
import type { CliOutput } from './index.js';

const globalKeys = ['engine', 'service', 'labeler', 'label_service', 'label_model'] as const;
/** Settings of the removed semantic reviewer; old files keep loading. */
const retiredKeys = ['reviewer', 'review_service', 'review_model'];
type GlobalKey = (typeof globalKeys)[number];
type Endpoint = Partial<Services[string]>;
export type UserConfig = Partial<Record<GlobalKey, string>> & {
  services: Record<string, Endpoint>;
};

const fields = ['type', 'baseURL', 'model', 'apiKey', 'apiKeyEnv'] as const;
const serviceName = /^[a-zA-Z][\w-]{0,63}$/;
const types = ['litellm', 'openai-compatible', 'anthropic-compatible'] as const;
const usage = `Usage: tracemetis config [--global] <key> [<value>]
       tracemetis config [--global] get <key> | set [--stdin] <key> [<value>] | unset <key> | list
Keys: ${globalKeys.join(', ')}
Endpoints: service.<name>.{${fields.join(',')}}
File: ~/.tracemetis/config.json
List masks API keys. An explicit get prints the selected value.
`;

function keyPath(key: string) {
  const parts = key.split('.');
  const global = globalKeys.find((k) => k === key.toLowerCase());
  if (global) return { global } as const;
  const [section, name, field] = parts;
  const property = fields.find((f) => f.toLowerCase() === field?.toLowerCase());
  if (
    parts.length === 3 &&
    ['service', 'services'].includes(section!.toLowerCase()) &&
    name &&
    serviceName.test(name) &&
    property
  )
    return { name, property } as const;
  throw new Error('Unknown configuration key. See tracemetis config --help.');
}

function validate(
  key: GlobalKey | (typeof fields)[number],
  value: unknown,
): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value))
    throw new Error(`Expected a non-empty single-line value for ${key}`);
  switch (key) {
    case 'engine':
      if (!['anyagent', 'cli'].includes(value)) throw new Error('engine must be anyagent or cli');
      break;
    case 'labeler':
      if (!['claude', 'codex', 'pi', 'cursor'].includes(value))
        throw new Error(`${key} must be claude, codex, pi or cursor`);
      break;
    case 'service':
    case 'label_service':
      if (!serviceName.test(value)) throw new Error('Invalid service name');
      break;
    case 'apiKeyEnv':
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
        throw new Error('Invalid environment variable name');
      break;
    case 'baseURL': {
      const url = URL.parse(value);
      if (
        !url ||
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error(
          'baseURL must be an HTTP(S) endpoint without credentials, query or fragment',
        );
      break;
    }
    case 'type':
      if (!types.some((t) => t === value))
        throw new Error('Service type must be ' + types.join(', '));
  }
}

function set(config: UserConfig, key: string, value: unknown) {
  const path = keyPath(key);
  if (path.global) {
    validate(path.global, value);
    config[path.global] = value;
    return;
  }
  const field = path.property;
  validate(field, value);
  const endpoint = (config.services[path.name] ??= {});
  switch (field) {
    case 'apiKeyEnv':
      endpoint.apiKey = { env: value };
      break;
    case 'type':
      endpoint.type = value as (typeof types)[number];
      break;
    default:
      endpoint[field] = value;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readConfig(
  path = join(homedir(), '.tracemetis', 'config.json'),
): Promise<UserConfig> {
  const config: UserConfig = { services: Object.create(null) };
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return config;
    throw e;
  }
  // JSON parser diagnostics may include a fragment containing an API key.
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON in ' + path);
  }
  if (!object(data)) throw new Error('Expected a configuration object in ' + path);
  for (const [k, v] of Object.entries(data)) {
    if (retiredKeys.includes(k)) continue;
    if (k !== 'services') {
      if (!globalKeys.some((key) => key === k)) throw new Error('Unknown top-level key in ' + path);
      set(config, k, v);
      continue;
    }
    if (!object(v)) throw new Error('Expected a services object in ' + path);
    for (const [name, endpoint] of Object.entries(v)) {
      if (!serviceName.test(name) || !object(endpoint))
        throw new Error('Invalid service in ' + path);
      for (const [field, value] of Object.entries(endpoint)) {
        if (
          field === 'apiKey' &&
          object(value) &&
          Object.keys(value).length === 1 &&
          Object.hasOwn(value, 'env')
        )
          set(config, 'service.' + name + '.apiKeyEnv', value.env);
        else set(config, 'service.' + name + '.' + field, value);
      }
    }
  }
  return config;
}

function entries(config: UserConfig) {
  const result = new Map<string, string>();
  for (const key of globalKeys) if (config[key] !== undefined) result.set(key, config[key]);
  for (const [name, endpoint] of Object.entries(config.services)) {
    for (const [field, value] of Object.entries(endpoint)) {
      const prefix = 'service.' + name + '.';
      if (typeof value === 'string') result.set(prefix + field, value);
      else result.set(prefix + 'apiKeyEnv', value.env);
    }
  }
  return result;
}

async function update(key: string, value: string | undefined): Promise<boolean> {
  const path = join(homedir(), '.tracemetis', 'config.json');
  const lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Hold the lock from the read through the atomic replacement, as git config does.
  const handle = await open(lock, 'wx', 0o600).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new Error('Configuration is locked: ' + lock);
    throw e;
  });
  let committed = false;
  try {
    try {
      const config = await readConfig(path);
      if (value !== undefined) set(config, key, value);
      else {
        const p = keyPath(key);
        if (p.global) {
          if (config[p.global] === undefined) return false;
          delete config[p.global];
        } else {
          const field = p.property === 'apiKeyEnv' ? 'apiKey' : p.property;
          const endpoint = config.services[p.name];
          if (
            !endpoint ||
            endpoint[field] === undefined ||
            (field === 'apiKey' &&
              (typeof endpoint.apiKey === 'object') !== (p.property === 'apiKeyEnv'))
          )
            return false;
          delete endpoint[field];
          if (Object.keys(endpoint).length === 0) delete config.services[p.name];
        }
      }
      await handle.writeFile(JSON.stringify(config, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(lock, path);
    committed = true;
    return true;
  } finally {
    if (!committed) await unlink(lock);
  }
}

export async function runConfig(input: readonly string[], output: CliOutput): Promise<number> {
  const args = [...input];
  if (args[0] === '--global') args.shift();
  let action = args.shift();
  if (!action || action === '--help' || action === '-h') {
    output.stdout(usage);
    return action ? 0 : 2;
  }
  const actions = ['list', 'get', 'set', 'unset'];
  if (actions.includes(action) && args[0] === '--global') args.shift();
  if (action === '-l') action = 'list';
  else if (action.startsWith('--') && actions.includes(action.slice(2))) action = action.slice(2);
  else if (!actions.includes(action)) {
    args.unshift(action);
    action = args.length === 1 ? 'get' : 'set';
  }
  const fromStdin = action === 'set' && args[0] === '--stdin';
  if (fromStdin) args.shift();
  const expected = action === 'list' ? 0 : action === 'set' && !fromStdin ? 2 : 1;
  if (args.length !== expected) {
    output.stderr(usage);
    return 2;
  }
  try {
    if (action === 'list') {
      const all = entries(await readConfig());
      for (const key of [...all.keys()].sort())
        output.stdout(key + '=' + (key.endsWith('.apiKey') ? '[redacted]' : all.get(key)) + '\n');
      return 0;
    }
    const key = args[0]!;
    const path = keyPath(key);
    if (action === 'get') {
      const value = entries(await readConfig()).get(
        path.global ?? `service.${path.name}.${path.property}`,
      );
      if (value === undefined) return 1;
      output.stdout(value + '\n');
      return 0;
    }
    let value = args[1];
    if (fromStdin) {
      process.stdin.setEncoding('utf8');
      let text = '';
      for await (const chunk of process.stdin) text += chunk;
      value = text.replace(/\r?\n$/u, '');
    }
    return (await update(key, value)) ? 0 : 1;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}
