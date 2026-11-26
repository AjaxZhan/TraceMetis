#!/usr/bin/env node
// A stand-in for the Antigravity CLI (`agy`) in headless stream-json mode, for adapter tests.
// FIXTURE_SCENARIO picks the behavior; FIXTURE_LOG, when set, receives one JSON line per run
// with the arguments, working directory, prompt and the workspace agent it found.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { clearInterval, setInterval, setTimeout } from 'node:timers';

const args = process.argv.slice(2);
const scenario = process.env.FIXTURE_SCENARIO ?? 'text';
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');

if (args[0] === 'models') {
  if (scenario === 'signed-out') {
    process.stderr.write('error: authentication required\n');
    process.exit(1);
  }
  process.stdout.write('Fetching available models...\n');
  process.stdout.write('gemini-a-high\tGemini A (High)\ngemini-a-low\tGemini A (Low)\n');
  process.stdout.write('gemini-a-high\tGemini A (High)\nflash\tflash\n');
  process.exit(0);
}

const agent = flag('--agent');
const conversation = flag('--conversation') ?? 'conversation-fixture';
let definition;
try {
  definition = readFileSync(join(process.cwd(), '.agents', 'agents', agent, 'agent.md'), 'utf8');
} catch {
  definition = undefined;
}

const lines = createInterface({ input: process.stdin });
const prompts = [];
lines.on('line', (line) => {
  const message = JSON.parse(line);
  prompts.push(message.message.content);
});
lines.on('close', () => {
  if (process.env.FIXTURE_LOG)
    appendFileSync(
      process.env.FIXTURE_LOG,
      JSON.stringify({ args, cwd: process.cwd(), prompts, definition }) + '\n',
    );
  const resumed = args.includes('--conversation');
  send({
    event: 'init',
    conversation_id: conversation,
    init: {
      ...(flag('--model') ? { model: flag('--model') } : {}),
      cwd: process.cwd(),
      ...(scenario === 'other-agent' ? {} : { agent }),
      tools: ['view_file', 'run_command'],
      permission_mode: 'request-review',
    },
  });
  const step = (fields) =>
    send({ event: 'step_update', step_update: { conversation_id: conversation, ...fields } });
  step({ step_index: resumed ? 2 : 0, state: 'DONE', step_type: 'user_input' });
  if (scenario === 'tool') {
    step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file' });
    return setTimeout(() => process.exit(0), 5000);
  }
  if (scenario === 'wait') {
    const timer = setInterval(
      () => step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '.' }),
      20,
    );
    process.on('SIGTERM', () => {
      clearInterval(timer);
      process.exit(143);
    });
    return;
  }
  if (scenario === 'crash') process.exit(3);
  const response = scenario === 'error' ? '' : `{"turn": ${resumed ? 2 : 1}}`;
  const index = resumed ? 3 : 1;
  if (response) {
    step({ step_index: index, state: 'ACTIVE', step_type: 'agent_response', text_delta: response });
    step({
      step_index: index,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: '\n',
      usage: {
        input_tokens: 100,
        output_tokens: 7,
        thinking_tokens: 5,
        cache_read_tokens: scenario === 'bad-usage' ? 'many' : 40,
        total_tokens: 107,
      },
    });
    step({
      step_index: index + 1,
      state: 'DONE',
      step_type: 'checkpoint',
      usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, total_tokens: 12 },
    });
  }
  send({
    event: 'result',
    result: {
      conversation_id: conversation,
      status: scenario === 'error' ? 'ERROR' : 'SUCCESS',
      response: response ? response + '\n' : '',
      ...(scenario === 'error' ? { error: 'authentication required' } : {}),
      num_turns: resumed ? 2 : 1,
      // Totals of every turn of the conversation, as Antigravity reports them.
      usage: { input_tokens: 9999, output_tokens: 99, cache_read_tokens: 0, total_tokens: 10098 },
    },
  });
});
