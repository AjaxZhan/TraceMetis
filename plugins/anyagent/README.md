# @tracemetis/anyagent

Text-only agent sessions with one definition and model services across several agent
backends. `@tracemetis/model-anyagent` runs every analysis stage through it, and only that
package may depend on it (`tooling/boundaries.js`).

## Contents

- **Runtime** (`AnyAgent`, `AgentSession`, `AgentRun`): sessions, resume, cancellation,
  per-run output limits and model provenance. `FileSessionStore` keeps snapshots and
  event journals; `MemorySessionStore` keeps them in memory.
- **Backends**: `ClaudeAdapter`, `CodexAdapter`, `PiAdapter`, `CursorAdapter`,
  `CodeBuddyAdapter` and `AntigravityAdapter`. An agent is a name and instructions. Every session advertises no
  tools, MCP servers or project memory, and a run fails if the backend requests a tool.
- **Model services** (`LlmServices`): named endpoints that replace a backend's own login.

## Model services

Register services on the runtime and pick one per session with `llm`. Omit `llm` to keep
the backend's login or environment credentials.

```ts
const runtime = new AnyAgent({
  adapters: [new ClaudeAdapter(), new CodexAdapter(), new CodeBuddyAdapter()],
  services: {
    gateway: {
      type: 'litellm', // or 'openai-compatible' (default) / 'anthropic-compatible'
      baseURL: 'http://127.0.0.1:4000',
      apiKey: { env: 'LITELLM_API_KEY' },
      model: 'my-model',
    },
  },
});
const session = await runtime.createSession(agent, { backend: 'claude', llm: 'gateway' });
```

| Backend     | Service protocol                      | Binding                                                  |
| ----------- | ------------------------------------- | -------------------------------------------------------- |
| Claude      | Anthropic Messages                    | Per-query `ANTHROPIC_BASE_URL`, key and model variables  |
| Codex       | Responses                             | Per-run custom `model_providers` entry; key in child env |
| Pi          | Chat Completions / Anthropic Messages | Per-run in-memory provider and key                       |
| CodeBuddy   | Chat Completions                      | Per-session child environment                            |
| Cursor      | None                                  | Cursor login or `CURSOR_API_KEY`; services are rejected  |
| Antigravity | None                                  | `agy` sign-in; services are rejected                     |

Supply the OpenAI-compatible API base (usually ending in `/v1`) or the Anthropic server
root. For `litellm`, supply the proxy root; `/v1` is added for the Chat Completions and
Responses backends. Keys are resolved for each run, never written to snapshots, and
redacted from errors. A session records the service name and an endpoint hash: rotating
the key is allowed, changing the endpoint requires a new session.

## Tests

`tests/anyagent-*.test.ts` cover the runtime, model services and each backend. Real
SDK cases run against local protocol fixtures in `tests/fixtures/anyagent/` and need no
model credentials.
