import { open, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Action, TraceEvent } from '@tracemetis/core';
import { antigravityNotice, antigravityRequest, TRANSCRIPT_PATH } from './antigravity-log.js';
import type { TrajectoryFormat } from './checkpoint.js';
import { cursorQuery, messageTexts, originFile, sideChatStart } from './cursor-log.js';
import { contentText, object, record, string, toolArguments, type JsonObject } from './json.js';

export interface SubagentUsage {
  readonly toolUses?: number;
  readonly durationMs?: number;
  readonly totalTokens?: number;
}

export interface ExtractedSubagent {
  /** Stable identifier within the session (`sa-1`, `sa-2`, …). */
  readonly id: string;
  /** 1-based index of the parent action that dispatched (or received) this subagent. */
  readonly actionIndex: number;
  /** 1-based index of a separate async report action, when distinct from `actionIndex`. */
  readonly reportActionIndex?: number;
  /** Subagent role or type, such as `Explore`, `general-purpose`, `oracle` or `pilot_c`. */
  readonly agentType?: string;
  /** Short readable description of the delegated goal. */
  readonly description: string;
  /** Native agent or child thread ID recorded in the parent log, when present. */
  readonly nativeAgentId?: string;
  /** Requested model override, when present. */
  readonly model?: string;
  readonly status: 'completed' | 'failed' | 'running';
  /** Delegated task instructions sent by the parent agent. */
  readonly prompt?: string;
  /** Final report returned to the parent agent, stripped of harness metadata trailers. */
  readonly report?: string;
  readonly usage?: SubagentUsage;
}

export interface ResolvedSubagent extends ExtractedSubagent {
  readonly child?: {
    readonly format: TrajectoryFormat;
    readonly path: string;
    readonly actions?: number;
    readonly failedActions?: number;
  };
}

const USAGE_BLOCK = /<usage>([\s\S]*?)<\/usage>/gu;
const AGENT_TRAILER =
  /\n*\bagentId:\s*([A-Za-z0-9_-]+)(?:\s*\([^)\n]*\))?\s*(?:\n<usage>[\s\S]*?<\/usage>)?\s*$/u;
const ASYNC_LAUNCH = /^\s*Async agent launched\b/iu;

const oneLine = (s: string) => s.replace(/\s+/gu, ' ').trim();
const clip = (s: string, max = 96) => {
  const chars = Array.from(oneLine(s));
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
};
const normalizePrompt = (s: string) => s.replace(/\s+/gu, ' ').trim();

function firstMeaningfulLine(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^#+\s*/u, '').trim();
    if (line) return clip(line, 92);
  }
  return clip(text, 92);
}

/** Extracts Claude Code's `agentId` and `<usage>` trailer and returns the clean report body. */
export function parseSubagentOutput(
  rawText: string | undefined,
  meta?: JsonObject,
): {
  readonly report?: string;
  readonly nativeAgentId?: string;
  readonly usage?: SubagentUsage;
  readonly asyncLaunch: boolean;
} {
  let nativeAgentId = meta ? string(meta.agentId) : undefined;
  let toolUses =
    meta && typeof meta.totalToolUseCount === 'number' ? meta.totalToolUseCount : undefined;
  let durationMs =
    meta && typeof meta.totalDurationMs === 'number' ? meta.totalDurationMs : undefined;
  let totalTokens = meta && typeof meta.totalTokens === 'number' ? meta.totalTokens : undefined;

  if (!rawText) {
    const usage =
      toolUses !== undefined || durationMs !== undefined || totalTokens !== undefined
        ? {
            ...(toolUses !== undefined ? { toolUses } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
          }
        : undefined;
    return {
      ...(nativeAgentId ? { nativeAgentId } : {}),
      ...(usage ? { usage } : {}),
      asyncLaunch: meta?.isAsync === true,
    };
  }

  for (const match of rawText.matchAll(USAGE_BLOCK)) {
    const body = match[1]!;
    const tokens = /(?:\btotal_tokens:\s*|<total_tokens>\s*)(\d+)/u.exec(body);
    const uses = /(?:\btool_uses:\s*|<tool_uses>\s*)(\d+)/u.exec(body);
    const dur = /(?:\bduration_ms:\s*|<duration_ms>\s*)(\d+)/u.exec(body);
    if (tokens) totalTokens ??= Number(tokens[1]);
    if (uses) toolUses ??= Number(uses[1]);
    if (dur) durationMs ??= Number(dur[1]);
  }
  const idMatch = /\bagentId:\s*([A-Za-z0-9_-]+)/u.exec(rawText);
  if (idMatch) nativeAgentId ??= idMatch[1];

  const stripped = rawText
    .replace(AGENT_TRAILER, '')
    .replace(USAGE_BLOCK, '')
    .replace(/\n*\bagentId:\s*[A-Za-z0-9_-]+[^\n]*$/u, '')
    .trim();
  const asyncLaunch = meta?.isAsync === true || ASYNC_LAUNCH.test(stripped);
  const report = !asyncLaunch && stripped ? stripped : undefined;
  const usage =
    toolUses !== undefined || durationMs !== undefined || totalTokens !== undefined
      ? {
          ...(toolUses !== undefined ? { toolUses } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
        }
      : undefined;
  return {
    ...(report ? { report } : {}),
    ...(nativeAgentId ? { nativeAgentId } : {}),
    ...(usage ? { usage } : {}),
    asyncLaunch,
  };
}

/** Parses `<task-notification>` payloads for background subagents (not background shell commands). */
export function parseTaskNotification(text: string): {
  readonly taskId?: string;
  readonly toolUseId?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly result?: string;
  readonly usage?: SubagentUsage;
} | null {
  if (!text.includes('<task-notification>')) return null;
  const tag = (name: string) =>
    new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, 'u').exec(text)?.[1]?.trim();
  const summary = tag('summary');
  const result = tag('result');
  // Background shell commands report "Background command ..."; keep only agent notifications.
  if (summary && /^Background command\b/iu.test(summary) && !result) return null;
  if (!result && !(summary && /\bAgent\b/iu.test(summary))) return null;
  const parsed = parseSubagentOutput(text);
  const taskId = tag('task-id');
  const toolUseId = tag('tool-use-id');
  const status = tag('status');
  return {
    ...(taskId ? { taskId } : {}),
    ...(toolUseId && toolUseId !== 'REDACTED' ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
    ...(result ? { result } : {}),
    ...(parsed.usage ? { usage: parsed.usage } : {}),
  };
}

function cursorTaskArgs(name: string, rawInput: unknown): JsonObject | null {
  if (name === 'Task' || name === 'Agent') return object(rawInput) ? rawInput : {};
  if (name === 'CallDynamicTool' && object(rawInput)) {
    if (string(rawInput.namespace) === 'cursor' && string(rawInput.toolName) === 'Task') {
      const parsed = toolArguments(rawInput.arguments);
      return object(parsed) ? parsed : {};
    }
  }
  return null;
}

interface AsyncReport {
  readonly actionIndex: number;
  readonly who?: string;
  readonly toolUseId?: string;
  readonly status?: string;
  readonly text: string;
  readonly usage?: SubagentUsage;
  used?: boolean;
}

/**
 * Extracts every subagent invocation and report from a session's converted actions and events.
 * Works both on newly converted sessions and on existing saved analyses.
 */
export function extractSubagents(
  actions: readonly Action[],
  events: readonly TraceEvent[],
): ExtractedSubagent[] {
  const byEvent = new Map(events.map((e) => [e.id, e]));
  const resultByCall = new Map<string, TraceEvent>();
  for (const e of events) {
    if (e.kind === 'tool-result' && e.toolCallId) {
      resultByCall.set(`${e.sessionId}\0${e.agentId}\0${e.toolCallId}`, e);
    }
  }

  // Collect asynchronous reports (`AgentReport` and Codex `wait_agent` completions) first.
  const reports: AsyncReport[] = [];
  const waitOutputs = new Map<string, { text: string; failed?: boolean }>();
  actions.forEach((action, idx) => {
    const actionIndex = idx + 1;
    for (const id of action.eventIds) {
      const ev = byEvent.get(id);
      if (!ev || ev.kind !== 'tool-call') continue;
      const payload = object(ev.payload) ? ev.payload : {};
      const name = string(payload.name);
      if (name === 'AgentReport') {
        const input = record(payload.input);
        const text = string(input.text) ?? '';
        const usage = object(input.usage) ? (input.usage as SubagentUsage) : undefined;
        const who = string(input.who);
        const toolUseId = string(input.toolUseId);
        const status = string(input.status);
        reports.push({
          actionIndex,
          ...(who ? { who } : {}),
          ...(toolUseId ? { toolUseId } : {}),
          ...(status ? { status } : {}),
          text,
          ...(usage ? { usage } : {}),
        });
      } else if (name === 'wait_agent' || name === 'wait') {
        const res = ev.toolCallId
          ? resultByCall.get(`${ev.sessionId}\0${ev.agentId}\0${ev.toolCallId}`)
          : undefined;
        if (!res?.text) continue;
        const parsed = toolArguments(res.text);
        if (object(parsed) && object(parsed.status)) {
          for (const [agentId, state] of Object.entries(parsed.status)) {
            if (object(state)) {
              const completed = string(state.completed);
              const errored = string(state.errored) ?? string(state.failed);
              if (completed) waitOutputs.set(agentId, { text: completed });
              else if (errored) waitOutputs.set(agentId, { text: errored, failed: true });
            }
          }
        }
      }
    }
  });

  const list: ExtractedSubagent[] = [];
  actions.forEach((action, idx) => {
    const actionIndex = idx + 1;
    const isCursor = action.sessionId.startsWith('cursor:');
    for (const id of action.eventIds) {
      const ev = byEvent.get(id);
      if (!ev || ev.kind !== 'tool-call') continue;
      const payload = object(ev.payload) ? ev.payload : {};
      const name = string(payload.name) ?? '';
      const tool = string(payload.tool) ?? name;

      // 1. Claude Code / Cursor / WorkBuddy `Agent` or `Task` (including Cursor CallDynamicTool Task)
      const taskArgs = cursorTaskArgs(name, payload.input);
      if (taskArgs) {
        const agentType =
          string(taskArgs.subagent_type) ?? string(taskArgs.agent_type) ?? string(taskArgs.name);
        const prompt = string(taskArgs.prompt) ?? string(taskArgs.message) ?? string(taskArgs.task);
        const desc =
          string(taskArgs.description) ??
          (prompt ? firstMeaningfulLine(prompt) : (agentType ?? 'Subagent task'));
        const model = string(taskArgs.model);
        const res = ev.toolCallId
          ? resultByCall.get(`${ev.sessionId}\0${ev.agentId}\0${ev.toolCallId}`)
          : undefined;
        const resPayload = object(res?.payload) ? res.payload : undefined;
        const resMeta = object(resPayload?.meta) ? resPayload.meta : undefined;
        const parsed = parseSubagentOutput(res?.text, resMeta);

        const matchedReport = reports.find(
          (r) =>
            !r.used &&
            r.actionIndex >= actionIndex &&
            ((ev.toolCallId && r.toolUseId === ev.toolCallId) ||
              (parsed.nativeAgentId && r.who === parsed.nativeAgentId)),
        );
        if (matchedReport) matchedReport.used = true;

        const report = matchedReport?.text || parsed.report;
        const usage = matchedReport?.usage ?? parsed.usage;
        const failed =
          resPayload?.isError === true ||
          matchedReport?.status === 'failed' ||
          matchedReport?.status === 'killed';
        const status: ExtractedSubagent['status'] = failed
          ? 'failed'
          : matchedReport || (res && !parsed.asyncLaunch)
            ? 'completed'
            : isCursor && actionIndex < actions.length
              ? 'completed'
              : 'running';

        list.push({
          id: `sa-${list.length + 1}`,
          actionIndex,
          ...(matchedReport ? { reportActionIndex: matchedReport.actionIndex } : {}),
          ...(agentType ? { agentType } : {}),
          description: desc,
          ...(parsed.nativeAgentId ? { nativeAgentId: parsed.nativeAgentId } : {}),
          ...(model ? { model } : {}),
          status,
          ...(prompt ? { prompt } : {}),
          ...(report ? { report } : {}),
          ...(usage ? { usage } : {}),
        });
        continue;
      }

      // 2. Codex `spawn_agent` / `SpawnAgent`
      if (name === 'spawn_agent' || tool === 'SpawnAgent') {
        const args = object(payload.input) ? payload.input : record(toolArguments(payload.input));
        const who =
          string(args.task_name) ??
          string(args.nickname) ??
          string(args.target) ??
          string(args.name);
        const role = string(args.agent_role) ?? string(args.agent_type) ?? who;
        const prompt =
          string(args.message) ??
          string(args.prompt) ??
          string(args.instructions) ??
          string(args.task);
        const model = string(args.model);
        const res = ev.toolCallId
          ? resultByCall.get(`${ev.sessionId}\0${ev.agentId}\0${ev.toolCallId}`)
          : undefined;
        const resObj = res?.text ? toolArguments(res.text) : undefined;
        const spawnedId =
          (object(resObj) ? (string(resObj.agent_id) ?? string(resObj.id)) : undefined) ?? who;
        const nickname = object(resObj) ? string(resObj.nickname) : undefined;

        const matchKeys = new Set([who, spawnedId, nickname].filter((x): x is string => !!x));
        const matchingReports = reports.filter(
          (r) => !r.used && r.actionIndex > actionIndex && r.who && matchKeys.has(r.who),
        );
        for (const r of matchingReports) r.used = true;
        const lastReport = matchingReports.at(-1);
        const waited = spawnedId ? waitOutputs.get(spawnedId) : undefined;

        const report = lastReport?.text ?? waited?.text;
        const isError =
          (object(res?.payload) && res.payload.isError === true) || waited?.failed === true;
        const status: ExtractedSubagent['status'] = isError
          ? 'failed'
          : report !== undefined
            ? 'completed'
            : 'running';
        const description =
          who && prompt
            ? `${who} — ${firstMeaningfulLine(prompt)}`
            : prompt
              ? firstMeaningfulLine(prompt)
              : who
                ? `Subagent ${who}`
                : 'Spawn subagent';

        list.push({
          id: `sa-${list.length + 1}`,
          actionIndex,
          ...(lastReport ? { reportActionIndex: lastReport.actionIndex } : {}),
          ...(role ? { agentType: role } : {}),
          description,
          ...(spawnedId ? { nativeAgentId: spawnedId } : {}),
          ...(model ? { model } : {}),
          status,
          ...(prompt ? { prompt } : {}),
          ...(report ? { report } : {}),
        });
        continue;
      }

      // 3. Antigravity `invoke_subagent`: the subagent runs as a conversation of its own, named
      //    in the call's result, and reports back in messages from that conversation.
      if (name === 'invoke_subagent') {
        const args = object(payload.input) ? payload.input : {};
        const agentType = string(args.TypeName);
        const prompt = string(args.Prompt);
        const model = string(args.Model);
        const res = ev.toolCallId
          ? resultByCall.get(`${ev.sessionId}\0${ev.agentId}\0${ev.toolCallId}`)
          : undefined;
        const conversation = res?.text
          ? /"conversationId":\s*"([^"]+)"/u.exec(res.text)?.[1]
          : undefined;
        const matching = conversation
          ? reports.filter((r) => !r.used && r.actionIndex > actionIndex && r.who === conversation)
          : [];
        for (const r of matching) r.used = true;
        const last = matching.at(-1);
        const failed = object(res?.payload) && res.payload.isError === true;
        list.push({
          id: `sa-${list.length + 1}`,
          actionIndex,
          ...(last ? { reportActionIndex: last.actionIndex } : {}),
          ...(agentType ? { agentType } : {}),
          description:
            string(args.Role) ??
            (prompt ? firstMeaningfulLine(prompt) : (agentType ?? 'Subagent task')),
          ...(conversation ? { nativeAgentId: conversation } : {}),
          ...(model ? { model } : {}),
          status: failed ? 'failed' : last ? 'completed' : 'running',
          ...(prompt ? { prompt } : {}),
          ...(last?.text ? { report: last.text } : {}),
        });
      }
    }
  });

  // 4. Any unmatched `AgentReport` (e.g. a log slice that started after the spawn)
  for (const r of reports) {
    if (r.used) continue;
    list.push({
      id: `sa-${list.length + 1}`,
      actionIndex: r.actionIndex,
      ...(r.who ? { agentType: r.who, nativeAgentId: r.who } : {}),
      description: r.who ? `Subagent ${r.who} report` : 'Subagent report',
      status: r.status === 'failed' ? 'failed' : 'completed',
      ...(r.text ? { report: r.text } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
    });
  }

  return list;
}

interface ChildProbe {
  readonly path: string;
  readonly nativeId?: string;
  readonly sessionId?: string;
  readonly parentSession?: string;
  readonly firstPrompt?: string;
  readonly lastReply?: string;
  readonly mtimeMs: number;
}

async function originalSourcePath(path: string): Promise<string> {
  try {
    const hint: unknown = JSON.parse(await readFile(originFile(path), 'utf8'));
    if (object(hint) && string(hint.source)) return String(hint.source);
  } catch {
    // Direct file on disk.
  }
  return path;
}

/** Reads the head and tail of a JSONL child log to find its prompt, final reply and IDs. */
async function probeChildLog(format: TrajectoryFormat, path: string): Promise<ChildProbe | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || !info.size) return null;
    if (format === 'cursor' && (await sideChatStart(path)) > 0) return null;

    const CHUNK = 256 * 1024;
    const file = await open(path, 'r');
    let headText: string;
    let tailText: string;
    try {
      const headBuf = Buffer.alloc(Math.min(info.size, CHUNK));
      const { bytesRead: hb } = await file.read(headBuf, 0, headBuf.length, 0);
      headText = headBuf.subarray(0, hb).toString('utf8');
      if (info.size > CHUNK) {
        const start = info.size - CHUNK;
        const tailBuf = Buffer.alloc(CHUNK);
        const { bytesRead: tb } = await file.read(tailBuf, 0, tailBuf.length, start);
        const raw = tailBuf.subarray(0, tb).toString('utf8');
        const nl = raw.indexOf('\n');
        tailText = nl >= 0 ? raw.slice(nl + 1) : raw;
      } else {
        tailText = headText;
      }
    } finally {
      await file.close();
    }

    const parseLines = (chunk: string): JsonObject[] => {
      const out: JsonObject[] = [];
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const v: unknown = JSON.parse(trimmed);
          if (object(v)) out.push(v);
        } catch {
          // Partial line at chunk boundary.
        }
      }
      return out;
    };

    const headRows = parseLines(headText);
    const tailRows = tailText === headText ? headRows : parseLines(tailText);

    let nativeId: string | undefined;
    let sessionId: string | undefined;
    let parentSession: string | undefined;
    let firstPrompt: string | undefined;
    let lastReply: string | undefined;

    const stem = basename(path, '.jsonl');
    const agentFileMatch = /^agent-(.+)$/u.exec(stem);
    if (agentFileMatch) nativeId = agentFileMatch[1];
    // An Antigravity conversation is named by the folder its transcript is in.
    if (format === 'antigravity') nativeId = basename(dirname(dirname(dirname(path))));

    for (const row of headRows) {
      if (format === 'antigravity') {
        if (firstPrompt) break;
        const content = typeof row.content === 'string' ? row.content : '';
        if (row.type === 'USER_INPUT') firstPrompt = antigravityRequest(content).request;
        else if (row.type === 'SYSTEM_MESSAGE') {
          const notice = antigravityNotice(content);
          if (notice.kind === 'message') firstPrompt = notice.text;
        }
      } else if (format === 'claude-code') {
        sessionId ??= string(row.sessionId);
        nativeId ??= string(row.agentId);
        if (!firstPrompt && row.type === 'user' && object(row.message)) {
          const c = row.message.content;
          const text = typeof c === 'string' ? c : contentText(c);
          if (text && !text.trimStart().startsWith('<')) firstPrompt = text.trim();
        }
      } else if (format === 'workbuddy') {
        sessionId ??= string(row.sessionId);
        if (!firstPrompt && row.type === 'message' && row.role === 'user') {
          const text = contentText(row.content);
          const query = text ? (cursorQuery(text) ?? text.trim()) : undefined;
          if (query && !query.startsWith('<')) firstPrompt = query;
        }
      } else if (format === 'cursor') {
        nativeId ??= stem;
        if (!firstPrompt && row.role === 'user') {
          for (const t of messageTexts(row)) {
            const q = cursorQuery(t) ?? (!t.trimStart().startsWith('<') ? t.trim() : undefined);
            if (q) {
              firstPrompt = q;
              break;
            }
          }
        }
      } else if (format === 'codex') {
        if (row.type === 'session_meta') {
          const meta = record(row.payload);
          const src = object(meta.source) ? meta.source : {};
          sessionId ??= string(meta.id);
          nativeId ??= string(meta.id);
          if (object(src.subagent)) {
            parentSession ??= string(meta.parent_thread_id) ?? string(meta.forked_from_id);
          }
        } else if (!firstPrompt && row.type === 'response_item') {
          const item = record(row.payload);
          if (item.type === 'message' && item.role === 'user') {
            const text = contentText(item.content);
            if (
              text &&
              !text.trimStart().startsWith('<') &&
              !text.trimStart().startsWith('# AGENTS.md')
            )
              firstPrompt = text.trim();
          }
        }
      }
    }

    for (let i = tailRows.length - 1; i >= 0; i--) {
      const row = tailRows[i]!;
      if (format === 'antigravity' && row.type === 'PLANNER_RESPONSE') {
        const text = typeof row.content === 'string' ? row.content.trim() : '';
        if (text) {
          lastReply = text;
          break;
        }
      } else if (format === 'claude-code' && row.type === 'assistant' && object(row.message)) {
        const text = contentText(row.message.content)?.trim();
        if (text) {
          lastReply = text;
          break;
        }
      } else if (format === 'workbuddy' && row.type === 'message' && row.role === 'assistant') {
        const text = contentText(row.content)?.trim();
        if (text) {
          lastReply = text;
          break;
        }
      } else if (format === 'cursor' && row.role === 'assistant') {
        const texts = messageTexts(row).filter((t) => !/^\*\*[^*\n]+\*\*\n/u.test(t));
        const text = texts.join('\n\n').trim();
        if (text) {
          lastReply = text;
          break;
        }
      } else if (format === 'codex' && row.type === 'response_item') {
        const item = record(row.payload);
        if (item.type === 'message' && item.role === 'assistant') {
          const text = contentText(item.content)?.trim();
          if (text) {
            lastReply = text;
            break;
          }
        }
      }
    }

    return {
      path,
      ...(nativeId ? { nativeId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(parentSession ? { parentSession } : {}),
      ...(firstPrompt ? { firstPrompt } : {}),
      ...(lastReply ? { lastReply } : {}),
      mtimeMs: info.mtimeMs,
    };
  } catch {
    return null;
  }
}

async function listJsonl(directory: string, prefix = ''): Promise<string[]> {
  const names = await readdir(directory).catch(() => [] as string[]);
  return names
    .filter((n) => n.endsWith('.jsonl') && (!prefix || n.startsWith(prefix)))
    .sort()
    .map((n) => join(directory, n));
}

function promptsMatch(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const a = normalizePrompt(expected);
  const b = normalizePrompt(actual);
  if (!a || !b) return false;
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  return min >= 64 && (a.startsWith(b) || b.startsWith(a));
}

/**
 * Pairs extracted subagent calls with child `.jsonl` logs on disk when they exist, and fills in
 * missing reports (such as Cursor transcripts, whose parent logs carry no tool results).
 */
export async function resolveSubagentLogs(
  format: TrajectoryFormat,
  sourcePath: string | undefined,
  subagents: readonly ExtractedSubagent[],
  options: {
    readonly parentNativeSessionId?: string | undefined;
    readonly candidateChildPaths?: readonly string[] | undefined;
  } = {},
): Promise<ResolvedSubagent[]> {
  if (!subagents.length || !sourcePath) return [...subagents];
  const original = await originalSourcePath(sourcePath);
  const dir = dirname(original);
  const stem = basename(original, '.jsonl');

  const candidates = new Set<string>(options.candidateChildPaths ?? []);
  if (format === 'claude-code') {
    for (const p of await listJsonl(join(dir, stem, 'subagents'), 'agent-')) candidates.add(p);
    for (const p of await listJsonl(dir, 'agent-')) candidates.add(p);
  } else if (format === 'workbuddy') {
    for (const p of await listJsonl(join(dir, stem, 'subagents'), 'agent-')) candidates.add(p);
  } else if (format === 'cursor') {
    for (const p of await listJsonl(join(dir, 'subagents'))) candidates.add(p);
  } else if (format === 'codex') {
    for (const p of await listJsonl(dir, 'rollout-')) if (p !== original) candidates.add(p);
  } else if (format === 'antigravity') {
    // Subagents are conversations beside the parent's, in the same `brain` folder.
    const brain = dirname(dirname(dirname(dir)));
    for (const sa of subagents)
      if (sa.nativeAgentId) candidates.add(join(brain, sa.nativeAgentId, ...TRANSCRIPT_PATH));
  }

  if (!candidates.size) return [...subagents];

  const probes = (
    await Promise.all([...candidates].map((path) => probeChildLog(format, path)))
  ).filter((p): p is ChildProbe => {
    if (!p) return false;
    if (
      format === 'codex' &&
      options.parentNativeSessionId &&
      p.parentSession !== options.parentNativeSessionId
    )
      return false;
    if (
      format === 'claude-code' &&
      dirname(p.path) === dir &&
      p.sessionId &&
      p.sessionId !== stem &&
      (!options.parentNativeSessionId || p.sessionId !== options.parentNativeSessionId)
    )
      return false;
    return true;
  });
  probes.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

  const used = new Set<string>();
  const matched = new Map<string, ChildProbe>();

  // Pass 1: Exact native agent/thread ID match.
  for (const sa of subagents) {
    if (!sa.nativeAgentId) continue;
    const hit = probes.find((p) => !used.has(p.path) && p.nativeId === sa.nativeAgentId);
    if (hit) {
      used.add(hit.path);
      matched.set(sa.id, hit);
    }
  }

  // Pass 2: Delegated prompt match against child's first user message.
  for (const sa of subagents) {
    if (matched.has(sa.id) || !sa.prompt) continue;
    const hit = probes.find((p) => !used.has(p.path) && promptsMatch(sa.prompt, p.firstPrompt));
    if (hit) {
      used.add(hit.path);
      matched.set(sa.id, hit);
    }
  }

  // Pass 3: Dedicated `<session>/subagents` folder fallback in chronological order when counts match.
  if (format === 'cursor' || format === 'workbuddy') {
    const remainingSubs = subagents.filter((sa) => !matched.has(sa.id));
    const remainingProbes = probes.filter((p) => !used.has(p.path));
    if (remainingSubs.length && remainingSubs.length === remainingProbes.length) {
      remainingSubs.forEach((sa, i) => {
        const hit = remainingProbes[i]!;
        used.add(hit.path);
        matched.set(sa.id, hit);
      });
    }
  }

  return subagents.map((sa) => {
    const hit = matched.get(sa.id);
    if (!hit) return sa;
    const report = sa.report ?? hit.lastReply;
    const status = sa.status === 'running' && hit.lastReply ? 'completed' : sa.status;
    return {
      ...sa,
      status,
      ...(report ? { report } : {}),
      child: { format, path: hit.path },
    };
  });
}
