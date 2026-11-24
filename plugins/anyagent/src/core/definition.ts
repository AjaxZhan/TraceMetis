import { createHash } from 'node:crypto';
import type { AgentDefinition } from './types.js';
import { AnyAgentError } from './errors.js';

export function defineAgent(definition: AgentDefinition): AgentDefinition {
  if (!definition.name.trim()) throw new AnyAgentError('INVALID_AGENT', 'An agent needs a name.');
  return { name: definition.name, instructions: definition.instructions };
}
export function definitionHash(agent: AgentDefinition): string {
  return createHash('sha256').update(JSON.stringify(agent)).digest('hex');
}
