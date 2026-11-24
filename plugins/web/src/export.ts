import type {
  ExportInput,
  FrameLabel,
  JsonValue,
  Presentation,
  SessionView,
  TimelineFrame,
} from '@tracemetis/core';
import { validateExportInput } from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginDefinition } from '@tracemetis/plugin-sdk';
import { appAssets, faviconLink } from './assets.js';
import {
  OFFLINE_THEME_KEY,
  type AnalysisData,
  type AnalysisSummary,
  type SubagentSummary,
  type Theme,
} from './shared/protocol.js';
import { encodeFrames } from './shared/timeline.js';

export interface StaticPage {
  readonly title: string;
  readonly generatedAt: string;
  readonly analyses: readonly AnalysisData[];
  /** The colors the page opens with; without it, or with `auto`, the system decides. */
  readonly theme?: Theme | undefined;
}

/** Before anything paints, the theme the reader picked on an earlier visit replaces the embedded one. */
const storedTheme = `<script>try{var t=localStorage.getItem(${JSON.stringify(OFFLINE_THEME_KEY)}),r=document.documentElement;if(t==="auto")r.removeAttribute("data-theme");else if(t==="light"||t==="dark")r.setAttribute("data-theme",t)}catch(e){}</script>`;

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Embeddable JSON: escaping every '<' also defeats mixed-case closing tags in logged text. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * One self-contained document: styles, code and data are inline, and the content security
 * policy blocks every network request, so it opens from disk and never loads anything.
 */
export async function renderStaticPage(page: StaticPage): Promise<string> {
  const { script, style } = await appAssets();
  const theme =
    page.theme === 'light' || page.theme === 'dark' ? ` data-theme="${page.theme}"` : '';
  return `<!doctype html>
<html lang="en"${theme}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="generator" content="TraceMetis">
<title>${escapeHtml(page.title)}</title>${faviconLink}${storedTheme}<style>${style}</style></head><body>
<div id="app"></div>
<noscript>This offline page needs JavaScript to show the goal tree and its timeline.</noscript>
<script id="tracemetis-page" type="application/json">${scriptJson(page)}</script>
<script>${script.replace(/<\/(script)/gi, '<\\/$1')}</script>
</body></html>\n`;
}

/** Box text for a view recorded without a timeline. */
function presentationLabels(presentation: Presentation): Record<string, FrameLabel> {
  return Object.fromEntries(
    presentation.nodes.map((node) => [
      node.target.id,
      { title: node.title, ...(node.summary ? { result: node.summary.text } : {}) },
    ]),
  );
}

/** A view as one embedded analysis. Without a recorded timeline it has a single frame. */
export function viewAnalysis(
  view: SessionView,
  summary: Partial<AnalysisSummary> = {},
  subagents?: readonly SubagentSummary[],
): AnalysisData {
  const frames: readonly TimelineFrame[] = view.timeline?.length
    ? view.timeline
    : [
        {
          revision: view.snapshot.revision,
          actions: { from: 1, to: view.actions.length },
          accepted: true,
          snapshot: view.snapshot,
          labels: presentationLabels(view.presentation),
        },
      ];
  const last = frames.at(-1)!;
  return {
    summary: {
      id: summary.id ?? view.sessionId,
      directory: summary.directory ?? '',
      mode: summary.mode ?? 'complete',
      state: summary.state ?? 'complete',
      batches: frames.length,
      goals: last.snapshot.goals.length,
      analyzedActions: view.actions.length,
      observedActions: view.actions.length,
      managed: false,
      ...summary,
    },
    actions: view.actions,
    frames: encodeFrames(frames),
    presentation: view.presentation,
    ...(subagents?.length ? { subagents } : {}),
    // Model reasoning is not part of the shareable record.
    events: view.events.filter((event) => event.kind !== 'reasoning'),
  };
}

export interface WebExportOptions {
  readonly title?: string;
  readonly theme?: Theme;
}

export function parseWebExportOptions(value: JsonValue | undefined): WebExportOptions {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Web export options must be an object');
  const record = value as { readonly [key: string]: JsonValue };
  for (const key of Object.keys(record))
    if (key !== 'title' && key !== 'theme') throw new Error(`Unknown web export option: ${key}`);
  if (record.title !== undefined && (typeof record.title !== 'string' || !record.title.trim()))
    throw new Error('Web export title must be a non-empty string');
  const { title, theme } = record;
  if (theme !== undefined && theme !== 'auto' && theme !== 'light' && theme !== 'dark')
    throw new Error('Web export theme must be auto, light or dark');
  return {
    ...(title === undefined ? {} : { title: title as string }),
    ...(theme === undefined ? {} : { theme }),
  };
}

export async function renderExport(
  input: ExportInput,
  options: WebExportOptions & { readonly generatedAt?: string } = {},
): Promise<string> {
  validateExportInput(input);
  const analyses = input.sessions.map((view) => viewAnalysis(view));
  return renderStaticPage({
    title: options.title ?? 'TraceMetis goal tree',
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    analyses,
    theme: options.theme,
  });
}

const plugin: PluginDefinition<'exporter', WebExportOptions, { readonly store: 'store' }> = {
  manifest: {
    id: 'tracemetis.web-export',
    kind: 'exporter',
    version: '0.1.0-dev.0',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Offline goal tree with timeline replay, details and action evidence.',
    dependencies: { store: 'store' },
  },
  parseConfig: parseWebExportOptions,
  async create(options, { store }, lifetime) {
    lifetime.signal.throwIfAborted();
    const disposed = new AbortController();
    return {
      service: {
        async export(input, context) {
          const signal = AbortSignal.any([lifetime.signal, context.signal, disposed.signal]);
          signal.throwIfAborted();
          if (input.sessions.some((s) => s.snapshot.runId !== context.runId))
            throw new Error('Exporter run ID does not match input');
          const html = await renderExport(input, options);
          signal.throwIfAborted();
          return [
            await store.write(new TextEncoder().encode(html), 'text/html', { ...context, signal }),
          ];
        },
      },
      async dispose() {
        disposed.abort();
      },
    };
  },
};
export default plugin;
