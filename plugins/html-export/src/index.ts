import { readFile } from 'node:fs/promises';
import type { ExportInput } from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginDefinition } from '@tracemetis/plugin-sdk';
import { mountPage } from './browser.js';
import { buildPage, parseHtmlOptions, type HtmlOptions } from './model.js';

export { buildPage, parseHtmlOptions, type HtmlOptions } from './model.js';
export { defaultPresentation, parsePresentation, parseActions, parseEvents } from './validation.js';

/** Portable document: embedded styles, code and data; no network resources or model calls. */
export async function renderGoalHtml(
  input: ExportInput,
  options: HtmlOptions = {},
): Promise<string> {
  const data = buildPage(input, options);
  const css = await readFile(new URL('../assets/page.css', import.meta.url), 'utf8');
  // Escaping every '<' also protects against mixed-case closing script tags in untrusted logs.
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>目标树</title><style>${css}</style></head><body>
<header class="top"><h1 id="title"></h1><span id="meta" class="meta"></span><span class="grow"></span><select id="sessions" aria-label="会话"></select></header>
<main class="layout"><div class="left">
<section><div class="toolbar"><h2 class="label">目标树</h2><button id="expand">全部展开</button><button id="collapse">折叠子目标</button><button id="reset">默认展开</button></div>
<div class="scroll-x tree-viewport"><div id="tree" class="tree"></div></div></section>
<section><h2 class="label">目标与动作</h2><div id="table" class="card table"></div><p class="legend">深色刻度：直接归属 · 浅色刻度：子目标动作 · 橙点：意外 · 点击刻度查看动作</p></section>
<section><h2 class="label">全部动作 <span id="action-count"></span></h2><div class="toolbar"><input id="search" type="search" placeholder="搜索动作或目标" aria-label="搜索动作或目标"><label><input id="unknown" type="checkbox">只看未归属</label></div><div id="actions" class="card action-list"></div></section>
<footer id="identity" class="source mono"></footer></div><aside id="detail" class="card detail md" aria-label="目标详情"></aside></main>
<dialog id="action-dialog"><button id="close-action" class="close">关闭</button><div id="action-detail" class="md"></div></dialog>
<noscript>此离线页面需要启用 JavaScript 才能浏览目标树和动作。</noscript>
<script id="goal-data" type="application/json">${json}</script>
<script>(${mountPage.toString()})(JSON.parse(document.getElementById('goal-data').textContent));</script>
</body></html>\n`;
}

const plugin: PluginDefinition<'exporter', HtmlOptions, { readonly store: 'store' }> = {
  manifest: {
    id: 'tracemetis.html-export',
    kind: 'exporter',
    version: '0.1.0-dev.0',
    apiVersion: PLUGIN_API_VERSION,
    description: 'Offline goal tree, action attribution and evidence navigation.',
    dependencies: { store: 'store' },
  },
  parseConfig: parseHtmlOptions,
  async create(config, { store }, lifetime) {
    lifetime.signal.throwIfAborted();
    const options = parseHtmlOptions(config);
    const disposed = new AbortController();
    return {
      service: {
        async export(input, context) {
          const signal = AbortSignal.any([lifetime.signal, context.signal, disposed.signal]);
          signal.throwIfAborted();
          if (input.sessions.some((s) => s.snapshot.runId !== context.runId))
            throw new Error('Exporter run ID does not match input');
          const html = await renderGoalHtml(input, options);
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
