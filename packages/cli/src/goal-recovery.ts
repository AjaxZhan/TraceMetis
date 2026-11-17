import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentClient } from '@tracemetis/model-anyagent';
import type { CliModelCall } from '@tracemetis/model-cli';

export async function savedJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}
export type CallSummary = Omit<CliModelCall, 'rawOutput' | 'elapsedMs' | 'response' | 'client'> & {
  client: AgentClient;
  elapsedMs: number | null;
  engine?: 'anyagent';
  sessionId?: string;
  nativeSessionId?: string;
  runId?: string;
  identitySource: string;
  response: Omit<CliModelCall['response'], 'content'>;
};
export function callSummary(call: CliModelCall): CallSummary {
  const { model, inputTokens, outputTokens } = call.response;
  return {
    client: call.client,
    requestedModel: call.requestedModel,
    reportedModel: call.reportedModel,
    elapsedMs: call.elapsedMs,
    identitySource:
      call.client === 'codex'
        ? call.requestedModel
          ? 'requested'
          : 'backend-default'
        : 'reported',
    response: {
      model,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
  };
}
export async function recoveredCalls(
  directory: string,
  client: AgentClient,
): Promise<CallSummary[]> {
  const names = await readdir(directory);
  const calls: CallSummary[] = [];
  for (const name of names.filter((v) => v.endsWith('.response.json')).sort()) {
    const base = name.slice(0, -'.response.json'.length);
    if (names.includes(base + '.usage.json'))
      calls.push(await savedJson(join(directory, base + '.usage.json')));
    else {
      const { content, ...response } = await savedJson<CliModelCall['response']>(
        join(directory, name),
      );
      void content;
      const { model } = await savedJson<{ model?: string }>(
        join(directory, base + '.request.json'),
      );
      calls.push({
        client,
        requestedModel: model,
        reportedModel: response.model,
        identitySource: client === 'codex' ? (model ? 'requested' : 'backend-default') : 'reported',
        elapsedMs: null,
        response,
      });
    }
  }
  return calls;
}
