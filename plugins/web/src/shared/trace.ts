import type { JsonValue, TraceEvent } from '@tracemetis/core';

export interface ToolActionParts {
  readonly name: string | undefined;
  readonly calls: number;
  readonly input: string;
  readonly failed: number;
}

export interface ToolCallInfo {
  readonly name?: string | undefined;
  readonly badge?: string | undefined;
  readonly label?: string | undefined;
  readonly markdown?: string | undefined;
  readonly code?: string | undefined;
  readonly isSubagent: boolean;
}

export interface ToolResultInfo {
  readonly isError: boolean;
  readonly header?: string | undefined;
  readonly text: string;
  readonly rawText: string;
  readonly unwrapped: boolean;
  readonly renderMarkdown: boolean;
  readonly canToggleMarkdown: boolean;
}

const FAILED = / \[(\d+) failed\]$/u;
const SUBAGENT_TOOLS = new Set(['Task', 'Agent', 'Subagent', 'spawn_agent', 'call_subagent']);
const DIFF_HEAD = /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|---\s+\S|\+\+\+\s+\S|@@\s+-\d+)/mu;
const MD_TABLE = /^\|?.+\|.+\n\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/mu;
const MD_LIST = /^(?:[ \t]*(?:[-*+]|\d+[.)])\s+\S.*\n){2,}/mu;
const CODEX_EXEC_OUT =
  /^(Script [^\n]+(?:\nWall time [^\n]+)?)\s*\nOutput:\s*(?:\n+(Warning: [^\n]+(?:\nTotal output lines: [^\n]+)?))?\s*\n+(\{[\s\S]*\})\s*$/u;

function asRecord(value: JsonValue | undefined): Readonly<Record<string, JsonValue>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonValue>>)
    : undefined;
}

function asString(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Parses `Tool ×N: input / input [K failed]`, as action conversion groups tool calls. */
export function toolParts(description: string): ToolActionParts {
  const failure = FAILED.exec(description);
  const text = failure ? description.slice(0, failure.index) : description;
  const colon = text.indexOf(': ');
  const named = /^(\S+?)(?: ×(\d+))?$/u.exec(colon > 0 ? text.slice(0, colon) : text);
  return {
    name: named?.[1],
    calls: named?.[2] ? Number(named[2]) : 1,
    input: named ? (colon > 0 ? text.slice(colon + 2) : '') : text,
    failed: failure ? Number(failure[1]) : 0,
  };
}

/** True when `text` has clear Markdown structure and is not raw JSON or a unified diff. */
export function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^[[{][\s\S]*[\]}]$/u.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return false;
    } catch {
      // Not valid JSON; inspect for Markdown markers below.
    }
  }
  if (DIFF_HEAD.test(trimmed)) return false;
  if (/^\s*(?:`{3,}|~{3,})/mu.test(trimmed)) return true;
  if (MD_TABLE.test(trimmed)) return true;
  if (/\*\*[^*\n]+\*\*/u.test(trimmed)) return true;
  if (/\[[^\]]+\]\([^)\s]+\)/u.test(trimmed)) return true;
  if (trimmed.includes('\n') && /^\s*#{1,6}\s+\S/mu.test(trimmed)) return true;
  if (MD_LIST.test(trimmed)) return true;
  return false;
}

/** Extracts displayable fields from a `tool-call` event payload across agent formats. */
export function describeToolCall(event: Pick<TraceEvent, 'payload'>): ToolCallInfo {
  const payload = asRecord(event.payload);
  if (!payload) return { isSubagent: false };
  const name = asString(payload.name) ?? asString(payload.tool);
  const toolKind = asString(payload.tool);
  const inputVal = payload.input;
  const inputObj = asRecord(inputVal);
  const isSubagent = !!name && SUBAGENT_TOOLS.has(name);

  const who = asString(inputObj?.who) ?? asString(inputObj?.subagent_type);
  const badge = who ?? (toolKind && toolKind !== name ? toolKind : undefined);

  let markdown: string | undefined;
  let code: string | undefined;
  if (name === 'AgentReport') {
    markdown = asString(inputObj?.text);
  } else if (isSubagent) {
    markdown = asString(inputObj?.prompt);
  }

  if (!markdown) {
    if (typeof inputVal === 'string' && inputVal.trim()) {
      code = inputVal;
    } else if (inputObj) {
      code = asString(inputObj.command) ?? asString(inputObj.cmd);
    }
  }

  const rawLabel =
    asString(payload.label) ??
    asString(inputObj?.description) ??
    asString(inputObj?.file_path) ??
    asString(inputObj?.path) ??
    asString(inputObj?.pattern);
  const label =
    rawLabel && rawLabel.trim() !== code?.trim() && rawLabel.trim() !== markdown?.trim()
      ? rawLabel
      : undefined;

  return { name, badge, label, markdown, code, isSubagent };
}

function unwrapCodexExec(rawText: string): { header: string; output: string } | undefined {
  const m = CODEX_EXEC_OUT.exec(rawText);
  if (!m) return undefined;
  try {
    const parsed = JSON.parse(m[3]!) as unknown;
    const obj =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    if (typeof obj?.output !== 'string') return undefined;
    const head = m[1]!.replace(/\s*\n\s*/gu, ' · ');
    const warn = m[2] ? ` · ${m[2].split('\n')[0]}` : '';
    return {
      header: head + warn,
      output: obj.output.replace(/^\n+/u, ''),
    };
  } catch {
    return undefined;
  }
}

/** Normalizes a `tool-result` event for display while preserving `rawText` for raw view. */
export function formatToolResult(
  event: Pick<TraceEvent, 'text' | 'payload'>,
  pairedSubagent = false,
): ToolResultInfo {
  const payload = asRecord(event.payload);
  const isError = payload?.isError === true;
  const rawText = event.text ?? '';
  const unwrapped = unwrapCodexExec(rawText);
  const text = unwrapped ? unwrapped.output : rawText;
  const md = looksLikeMarkdown(text);
  return {
    isError,
    header: unwrapped?.header,
    text,
    rawText,
    unwrapped: !!unwrapped,
    renderMarkdown: pairedSubagent && md,
    canToggleMarkdown: md,
  };
}
