# @tracemetis/anyagent

Agent sessions with one definition, shared tools, MCP servers and model services across
several agent backends. `@tracemetis/model-anyagent` runs every analysis stage through it.

This package started as a copy of the library part of
[chao-peng/AnyAgent](https://github.com/chao-peng/AnyAgent) at commit `ffe69be` and is
now maintained here. Only `@tracemetis/model-anyagent` may depend on it
(`tooling/boundaries.js`).

## Contents

- **Runtime** (`AnyAgent`, `AgentSession`, `AgentRun`): sessions, resume, cancellation,
  approvals, per-run output limits and model provenance. `FileSessionStore` keeps
  snapshots and event journals; `MemorySessionStore` keeps them in memory.
- **Tools and MCP**: `defineTool`, schema validation, upstream MCP servers over stdio or
  HTTP, and a loopback MCP bridge that exposes shared tools to SDK backends.
- **Backends**: `ClaudeAdapter`, `CodexAdapter`, `PiAdapter`, `CursorAdapter`,
  `CodeBuddyAdapter`, and `NativeAdapter` with `OpenAIChatModel`. All but Native support
  text-only sessions (`textOnly: true`), which advertise no tools and fail on a tool
  request.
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

| Backend   | Service protocol                      | Binding                                                  |
| --------- | ------------------------------------- | -------------------------------------------------------- |
| Native    | Chat Completions                      | Per-run OpenAI-compatible client                         |
| Claude    | Anthropic Messages                    | Per-query `ANTHROPIC_BASE_URL`, key and model variables  |
| Codex     | Responses                             | Per-run custom `model_providers` entry; key in child env |
| Pi        | Chat Completions / Anthropic Messages | Per-run in-memory provider and key                       |
| CodeBuddy | Chat Completions                      | Per-session child environment                            |
| Cursor    | None                                  | Cursor login or `CURSOR_API_KEY`; services are rejected  |

Supply the OpenAI-compatible API base (usually ending in `/v1`) or the Anthropic server
root. For `litellm`, supply the proxy root; `/v1` is added for the Chat Completions and
Responses backends. Keys are resolved for each run, never written to snapshots, and
redacted from errors. A session records the service name and an endpoint hash: rotating
the key is allowed, changing the endpoint requires a new session.

## Not included

AnyAgent's `anyagent` command, web workbench, HTTP server, demo model, workspace file
tools and `defineConfig` stay in the original repository. TraceMetis has its own CLI, web
app and configuration.

## Tests

`tests/anyagent-*.test.ts` cover the runtime, model services, MCP and each backend. Real
SDK cases run against local protocol fixtures in `tests/fixtures/anyagent/` and need no
model credentials.
