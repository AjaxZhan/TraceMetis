import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { listAgentModels, type AgentCall, type AgentClient } from '@tracemetis/model-anyagent';
import { HostError, type HealthState } from '@tracemetis/web';
import type { ProviderConfig } from './config.js';
import { listModels, type AgentModelLister } from './config-editor.js';

/** Agents whose login the service shows; the others have no local status command. */
export const HEALTH_AGENTS = ['claude', 'codex', 'cursor', 'antigravity'] as const;
export type HealthAgent = (typeof HEALTH_AGENTS)[number];

export type Probe = { readonly state: HealthState; readonly detail: string };

export interface HealthProbes {
  agent(client: HealthAgent): Promise<Probe>;
  provider(provider: ProviderConfig): Promise<Probe>;
}

/** How a model call of an analysis in this process ended. */
export type CallOutcome = {
  readonly client: AgentClient;
  /** Set when the call went to a configured provider instead of the agent's own login. */
  readonly provider?: string | undefined;
  readonly status: AgentCall['status'];
  readonly failure?: NonNullable<AgentCall['failure']>['code'] | undefined;
};

const observers = new Set<(outcome: CallOutcome) => void>();

export function observeModelCalls(observer: (outcome: CallOutcome) => void): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
}

export function reportModelCall(outcome: CallOutcome): void {
  for (const observer of observers) {
    try {
      observer(outcome);
    } catch {
      // Status display must never fail an analysis.
    }
  }
}

const CHECK_TIMEOUT_MS = 10_000;

function run(command: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>(
    (resolve) => {
      execFile(
        command,
        args,
        { timeout: CHECK_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          resolve({
            code,
            stdout: String(stdout),
            stderr: String(stderr),
            missing: error?.code === 'ENOENT',
          });
        },
      );
    },
  );
}

const AUTH_METHODS: Record<string, string> = {
  oauth_token: 'Claude account',
  api_key: 'API key',
};

/** Reads only local credentials; neither command calls a model. */
async function agentLogin(client: HealthAgent): Promise<Probe> {
  if (client === 'claude') {
    const result = await run('claude', ['auth', 'status', '--json']);
    if (result.missing) return { state: 'missing', detail: 'The claude command is not installed' };
    let status: { loggedIn?: unknown; authMethod?: unknown } | undefined;
    try {
      status = JSON.parse(result.stdout) as typeof status;
    } catch {
      status = undefined;
    }
    if (typeof status?.loggedIn !== 'boolean')
      return { state: 'unknown', detail: 'claude auth status gave no answer' };
    if (!status.loggedIn) return { state: 'down', detail: 'Not logged in; run claude and /login' };
    const method = typeof status.authMethod === 'string' ? status.authMethod : '';
    return { state: 'ok', detail: `Logged in (${AUTH_METHODS[method] ?? (method || 'login')})` };
  }
  if (client === 'cursor') return cursorLogin();
  if (client === 'antigravity') return antigravityLogin();
  const result = await run('codex', ['login', 'status']);
  if (result.missing) return { state: 'missing', detail: 'The codex command is not installed' };
  const said = (result.stdout + '\n' + result.stderr)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('WARNING'));
  if (result.code === 0) return { state: 'ok', detail: said ?? 'Logged in' };
  if (result.code === null)
    return { state: 'unknown', detail: 'codex login status gave no answer' };
  return { state: 'down', detail: 'Not logged in; run codex login' };
}

const CURSOR_SOURCES: Record<string, string> = {
  env: 'CURSOR_API_KEY',
  file: 'CURSOR_API_KEY_FILE',
  'service-account': 'service account',
  stored: 'agent-sdk login',
};

/** Asks Cursor whose the local credential is; no agent runs. The email is never shown. */
async function cursorLogin(): Promise<Probe> {
  let bin: string;
  try {
    bin = fileURLToPath(new URL('bin/agent-serve.js', import.meta.resolve('@grok/agent-sdk')));
  } catch {
    return { state: 'missing', detail: 'The Cursor Agent SDK is not installed' };
  }
  const result = await run(process.execPath, [bin, 'whoami', '--json']);
  let answer: { credentialSource?: unknown; error?: { message?: unknown } } | undefined;
  try {
    answer = JSON.parse(result.stdout) as typeof answer;
  } catch {
    answer = undefined;
  }
  if (result.code === 0 && typeof answer?.credentialSource === 'string')
    return {
      state: 'ok',
      detail: `Signed in (${CURSOR_SOURCES[answer.credentialSource] ?? answer.credentialSource})`,
    };
  const said = `${String(answer?.error?.message ?? '')}\n${result.stderr}`;
  if (/not signed in/i.test(said))
    return { state: 'down', detail: 'Not signed in; run npx agent-sdk login' };
  if (/did not authenticate/i.test(said))
    return { state: 'down', detail: 'Cursor refused the stored credential; sign in again' };
  return { state: 'unknown', detail: 'agent-sdk whoami gave no answer' };
}

/** Lists the models of the Antigravity account, which needs its sign-in; no turn starts. */
async function antigravityLogin(): Promise<Probe> {
  try {
    const models = await listAgentModels('antigravity', AbortSignal.timeout(CHECK_TIMEOUT_MS));
    return { state: 'ok', detail: `Signed in; lists ${models.length} models` };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'SDK_UNAVAILABLE')
      return { state: 'missing', detail: 'The agy command is not installed' };
    if (code === 'BACKEND_FAILED') return { state: 'down', detail: 'Not signed in; run agy' };
    return { state: 'unknown', detail: 'agy models gave no answer' };
  }
}

/**
 * The models of the key Cursor runs use, as `Cursor.models.list` rows. Agent SDK does not export
 * its key resolver, but only it knows the order of the key sources and where `agent-sdk login`
 * stores its key. The key is never shown.
 */
export async function cursorAccountModels(): Promise<unknown> {
  const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
  let resolveApiKey: () => Promise<{ apiKey: string } | undefined>;
  let sdk: { Cursor: { models: { list(options: { apiKey: string }): Promise<unknown> } } };
  try {
    const base = import.meta.resolve('@grok/agent-sdk');
    ({ resolveApiKey } = (await import(new URL('internal/cursor/credentials.js', base).href)) as {
      resolveApiKey: typeof resolveApiKey;
    });
    sdk = createRequire(base)('@cursor/sdk') as typeof sdk;
  } catch {
    throw failure('SDK_UNAVAILABLE', 'The Cursor Agent SDK is not installed');
  }
  const key = await resolveApiKey();
  if (!key)
    throw failure('AUTHENTICATION_REQUIRED', 'Not signed in to Cursor; run npx agent-sdk login');
  return sdk.Cursor.models.list({ apiKey: key.apiKey });
}

/** Asks the agents themselves, as an analysis on their own logins would set them up. */
export const listOwnModels: AgentModelLister = (client, signal) =>
  listAgentModels(client, signal, { cursorModels: cursorAccountModels });

/** Lists the provider's models: no tokens are spent, and the key is never shown. */
async function providerReach(provider: ProviderConfig): Promise<Probe> {
  if (!provider.baseURL) return { state: 'down', detail: 'No address' };
  const key = provider.apiKey;
  const secret = typeof key === 'string' ? key : key ? process.env[key.env] : undefined;
  if (key && typeof key === 'object' && !secret)
    return { state: 'down', detail: `The environment variable ${key.env} is not set` };
  try {
    const models = await listModels(provider.baseURL, provider.protocol, secret?.trim());
    return { state: 'ok', detail: `Reachable; lists ${models.length} models` };
  } catch (error) {
    if (error instanceof HostError) return { state: 'down', detail: error.message };
    throw error;
  }
}

export const defaultHealthProbes: HealthProbes = { agent: agentLogin, provider: providerReach };
