import type { Claim, DetailBlock, Evidence } from '@tracemetis/core';
import type { PageData, PageNode, PageSession } from './model.js';

/** Serialized into the offline document; keep runtime dependencies inside this function. */
export function mountPage(data: PageData): void {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const esc = (v: unknown) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
    );
  const status: Record<string, string> = {
    unknown: '未知',
    active: '进行中',
    achieved: '已完成',
    'partially-achieved': '部分完成',
    failed: '失败',
    abandoned: '已放弃',
    'not-attempted': '未执行',
    held: '保持',
    violated: '违反',
  };
  const kinds = { goal: '目标', attempt: '尝试', iteration: '迭代' };
  const states = new Map<string, { selected: string; collapsed: Set<string> }>();
  let session: PageSession = data.sessions[0]!;
  let nodes = new Map(session.nodes.map((n) => [n.id, n]));
  const state = () => states.get(session.id)!;
  const node = (id: string) => nodes.get(id)!;
  const title = (id: string) => node(id).presentation.title;
  const outcome = (n: PageNode) => n.presentation.summary?.text ?? '';
  const bad = (n: PageNode) =>
    ['failed', 'abandoned', 'not-attempted'].includes(n.goal?.status ?? '');
  const mark = (n: PageNode) =>
    n.constraint
      ? '<span class="chip">约束</span>'
      : bad(n)
        ? '<i class="x">×</i>'
        : '<i class="dot"></i>';
  const incident = (n: PageNode) =>
    n.goal?.incidents.length ? '<i class="dot warn" title="存在意外"></i>' : '';
  const choose = (id: string) =>
    `<button class="linkchip" data-node="${esc(id)}">${esc(title(id))}</button>`;
  const actionButton = (index: number) =>
    `<button class="ref" data-action="${index}">#${index}</button>`;
  const evidence = (e: Evidence): string => {
    const a = session.actions.find((a) =>
      e.eventId
        ? a.action.eventIds.includes(e.eventId)
        : a.events.some(
            (x) => x.source.uri === e.source.uri && x.source.locator === e.source.locator,
          ),
    );
    return `<div class="evidence">${a ? actionButton(a.index) : ''}${e.quote ? `<blockquote>${esc(e.quote)}</blockquote>` : ''}<span class="source mono">${esc(e.source.uri)} · ${esc(e.source.locator)}</span>${e.eventId ? `<span class="source mono">${esc(e.eventId)}</span>` : ''}</div>`;
  };
  const claim = (c: Claim) =>
    `<div>${esc(c.text)}${c.basis === 'observed' ? '' : `<span class="chip">${c.basis === 'reported' ? 'Agent 自述' : '推断'}</span>`}</div>${c.evidence.length ? `<details class="sources"><summary>依据 · ${c.evidence.length}</summary>${c.evidence.map(evidence).join('')}</details>` : ''}`;
  function block(b: DetailBlock): string {
    switch (b.kind) {
      case 'text':
        return claim(b.claim);
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        return `<${tag}>${b.items.map((c) => `<li>${claim(c)}</li>`).join('')}</${tag}>`;
      }
      case 'fields':
        return `<dl>${b.fields.map((f) => `<dt>${esc(f.label)}</dt><dd>${claim(f.value)}</dd>`).join('')}</dl>`;
      case 'table':
        return `<div class="scroll-x"><table><thead><tr>${b.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${b.evidence.length ? `<details class="sources"><summary>依据 · ${b.evidence.length}</summary>${b.evidence.map(evidence).join('')}</details>` : ''}`;
      case 'quote':
        return `${evidence(b.evidence)}${b.translation ? `<p>${esc(b.translation)}</p>` : ''}`;
    }
  }
  const toggle = (n: PageNode) =>
    n.children.length
      ? `<button class="tog" data-toggle="${esc(n.id)}" aria-label="展开或折叠 ${esc(n.presentation.title)}" aria-expanded="${!state().collapsed.has(n.id)}">${state().collapsed.has(n.id) ? '▸' : '▾'}</button>`
      : '';
  function box(id: string, depth: number): string {
    const n = node(id),
      open = !state().collapsed.has(id);
    const spread = n.spread && open;
    return `<div class="${spread ? 'spread' : 'box'}${depth > 1 ? ' deep' : ''}${bad(n) ? ' failed' : ''}${state().selected === id ? ' active' : ''}">
      <div class="node-heading">${toggle(n)}<button class="box-head" data-node="${esc(id)}"><span class="box-title">${mark(n)}<span title="${esc(n.presentation.title)}">${esc(n.presentation.title)}</span>${incident(n)}</span>${outcome(n) ? `<span class="box-result">${esc(outcome(n))}</span>` : ''}</button></div>
      ${n.children.length && open ? `<div class="${spread ? 'spread-body' : 'kids'}">${spread ? columns(n.children) : n.children.map((k) => box(k, depth + 1)).join('')}</div>` : ''}</div>`;
  }
  const precedes = (a: string, b: string) =>
    session.relations.some((r) =>
      r.kind === 'precedes' ? r.from === a && r.to === b : r.from === b && r.to === a,
    );
  function columns(ids: readonly string[], previous?: string): string {
    return `<div class="cols">${ids
      .map((id, i) => {
        const before = i > 0 ? ids[i - 1] : previous;
        return (
          (before
            ? `<span class="${precedes(before, id) ? 'arrow' : 'gap'}">${precedes(before, id) ? '→' : ''}</span>`
            : '') + box(id, 1)
        );
      })
      .join('')}</div>`;
  }
  function rootBox(id: string): string {
    const n = node(id);
    if (!n.children.length || state().collapsed.has(id)) return box(id, 0);
    const versions = n.goal?.versions ?? [];
    const cuts: { start: number; version: number; producer?: string }[] = [
      { start: 0, version: 0 },
    ];
    versions.slice(1).forEach((v, i) => {
      if (!v.producedBy) return;
      const lineage = new Set<string>();
      let current: string | null = v.producedBy;
      while (current && nodes.has(current)) {
        lineage.add(current);
        current = node(current).goal?.parentId ?? null;
      }
      const at = n.children.findIndex((k) => lineage.has(k)),
        start = at + 1;
      if (at >= 0 && start > cuts.at(-1)!.start && start < n.children.length)
        cuts.push({ start, version: i + 1, producer: v.producedBy });
    });
    return `<div class="root${state().selected === id ? ' active' : ''}"><div class="segs">${cuts
      .map((cut, i) => {
        const v = n.presentation.versions[cut.version];
        const label = v
          ? `目标 v${v.version}${cut.producer ? ' · 来自「' + title(cut.producer) + '」' : ''}`
          : '任务';
        return `<div class="seg"><button class="seg-head" data-node="${esc(id)}"><span class="k">${esc(label)}</span><span class="t">${esc(v?.title || n.presentation.title)}</span>${v?.line.text ? `<span class="l">${esc(v.line.text)}</span>` : ''}</button><div class="seg-body">${columns(n.children.slice(cut.start, cuts[i + 1]?.start), n.children[cut.start - 1])}</div></div>`;
      })
      .join(
        '',
      )}</div>${outcome(n) ? `<p class="root-result"><b>结果</b>${esc(outcome(n))}</p>` : ''}</div>`;
  }
  function renderTree(): void {
    const group = (ids: readonly string[], label: string) =>
      ids.length
        ? `<div class="side-row"><span class="muted">${label}</span>${ids.map((id) => box(id, 1)).join('')}</div>`
        : '';
    el('tree').innerHTML =
      session.roots.map(rootBox).join('') +
      group(session.side, '主线之外') +
      group(session.constraints, '持续约束');
  }
  const pos = (index: number) =>
    session.actions.length <= 1 ? 50 : ((index - 1) / (session.actions.length - 1)) * 100;
  function track(n: PageNode): string {
    if (!n.all.length) return '<div class="track"></div>';
    const own = new Set(n.direct),
      start = pos(n.all[0]!),
      end = pos(n.all.at(-1)!);
    return `<div class="track"><i class="span" style="left:${start}%;width:max(${end - start}%,4px)"></i>${n.all.map((i) => `<button class="tick ${own.has(i) ? 'own' : 'sub'}" style="left:${pos(i)}%" data-action="${i}" aria-label="动作 ${i}" title="动作 #${i}"></button>`).join('')}${(
      n.goal?.incidents ?? []
    )
      .map((x) => {
        const a = session.actions.find((a) => a.action.id === x.actionId);
        return a
          ? `<i class="inc" style="left:${pos(a.index)}%" title="${esc(x.description.text)}"></i>`
          : '';
      })
      .join('')}</div>`;
  }
  function rows(ids: readonly string[], depth = 0): string {
    return ids
      .map((id) => {
        const n = node(id);
        return `<div class="row${state().selected === id ? ' active' : ''}${bad(n) ? ' failed' : ''}"><div class="cell-goal" style="padding-left:${depth * 18}px">${toggle(n)}${mark(n)}<button class="names" data-node="${esc(id)}"><span class="n">${esc(n.presentation.title)} ${incident(n)}</span>${outcome(n) ? `<span class="r">${esc(outcome(n))}</span>` : ''}</button></div>${track(n)}<span class="count" title="直接归属 ${n.direct.length}，含子目标 ${n.all.length}">${n.direct.length}/${n.all.length}</span></div>${state().collapsed.has(id) ? '' : rows(n.children, depth + 1)}`;
      })
      .join('');
  }
  function renderTable(): void {
    const count = session.actions.length,
      ticks = count ? [...new Set([1, Math.ceil(count / 2), count])] : [];
    el('table').innerHTML =
      `<div class="row head"><span>目标与层级</span><div class="axis">${ticks.map((i) => `<span style="left:${pos(i)}%">#${i}</span>`).join('')}</div><span>直接/总计</span></div>${rows(session.roots)}${rows(session.side)}${rows(session.constraints)}`;
  }
  function renderActions(): void {
    const query = el<HTMLInputElement>('search').value.toLowerCase();
    const onlyUnknown = el<HTMLInputElement>('unknown').checked;
    const matches = session.actions.filter(
      (a) =>
        (!onlyUnknown || !a.assignment.target) &&
        `${a.index} ${a.action.description} ${a.assignment.target ? title(a.assignment.target.id) : '未归属'}`
          .toLowerCase()
          .includes(query),
    );
    el('actions').innerHTML =
      matches
        .map(
          (a) =>
            `<div class="act">${actionButton(a.index)}<span class="chip">${esc(a.action.kind)}</span> ${a.assignment.target ? choose(a.assignment.target.id) : '<span class="chip">未归属</span>'}<p>${esc(a.action.description)}</p></div>`,
        )
        .join('') || '<p class="muted">没有匹配的动作</p>';
    el('action-count').textContent = `${matches.length}/${session.actions.length}`;
  }
  function renderDetail(): void {
    const n = nodes.get(state().selected);
    if (!n) {
      el('detail').innerHTML = '<p>选择一个目标查看详情</p>';
      return;
    }
    const g = n.goal,
      c = n.constraint,
      p = n.presentation;
    const fullTitle = g?.title ?? c?.description;
    const path: string[] = [];
    let parent = g?.parentId ?? c?.goalId;
    while (parent) {
      path.unshift(parent);
      parent = node(parent).goal?.parentId;
    }
    const section = (name: string, body: string) =>
      body ? `<section><h4>${name}</h4>${body}</section>` : '';
    const claims = (items: readonly Claim[]) =>
      items.map((x) => `<div class="claim">${claim(x)}</div>`).join('');
    const related = session.relations.filter((r) => r.from === n.id || r.to === n.id);
    const unsure = session.uncertainties.filter((u) =>
      u.subjects.some(
        (s) =>
          s.id === n.id ||
          (s.kind === 'action' && n.direct.some((i) => session.actions[i - 1]!.action.id === s.id)),
      ),
    );
    const audit =
      section('依据', (g?.evidence ?? c?.evidence ?? []).map(evidence).join('')) +
      section(
        '先后与依赖',
        related
          .map(
            (r) =>
              `<p>${choose(r.from)} ${r.kind === 'precedes' ? '先于' : '依赖'} ${choose(r.to)}</p>${claim(r.rationale)}`,
          )
          .join(''),
      ) +
      section(
        '可讨论的判断',
        unsure
          .map(
            (u) =>
              `<p>当前：${esc(u.chosen)}</p><p>另一种可能：${esc(u.alternative)}</p>${claim(u.rationale)}`,
          )
          .join(''),
      ) +
      section(
        '动作归属',
        n.direct
          .map((i) => {
            const a = session.actions[i - 1]!;
            return `<div class="act">${actionButton(i)}${esc(a.action.description)}<div class="why">${claim(a.assignment.rationale)}</div></div>`;
          })
          .join('') || '<p>没有直接归属动作；可查看子目标或全部动作。</p>',
      );
    el('detail').innerHTML =
      `<p class="crumb">${path.map(choose).join(' › ')}</p><h3>${mark(n)}${esc(p.title)}</h3><div class="chips"><span class="chip">${status[g?.status ?? c?.status ?? 'unknown']}</span>${g ? `<span class="chip">${kinds[g.kind]}</span>` : `<span class="chip">作用范围：${c?.goalId ? esc(title(c.goalId)) : '整个运行'}</span>`}</div>
      ${fullTitle && fullTitle !== p.title ? `<p class="working-title">${esc(fullTitle)}</p>` : ''}
      ${p.summary ? section('结果', claim(p.summary)) : '<p class="muted">没有记录结果</p>'}
      ${p.sections
        .map((s, i) =>
          i === 0 && s.heading === '结论' && s.blocks.length === 1 && s.blocks[0]?.kind === 'text'
            ? `<blockquote class="conclusion">${claim(s.blocks[0].claim)}</blockquote>`
            : section(
                esc(s.heading),
                `${s.note ? `<p class="muted">${esc(s.note)}</p>` : ''}${s.blocks.map(block).join('')}`,
              ),
        )
        .join('')}
      ${section('目标版本', (g?.versions ?? []).map((v) => `<details class="version"><summary>v${v.version} · ${esc(v.description)}</summary>${v.producedBy ? `<p>来自 ${choose(v.producedBy)}</p>` : ''}${claims(v.requirements)}${v.evidence.map(evidence).join('')}</details>`).join(''))}
      ${section('要求', claims(g?.requirements ?? []))}${section('停止条件与参数', claims(g?.parameters ?? []))}
      ${section(
        '意外',
        (g?.incidents ?? [])
          .map((i) => {
            const a = session.actions.find((a) => a.action.id === i.actionId);
            return `${a ? actionButton(a.index) : ''}${claim(i.description)}`;
          })
          .join(''),
      )}
      ${section('未执行的步骤', claims(g?.skippedSteps ?? []))}
      ${section('下一层', n.children.map(choose).join(' '))}
      <details class="audit"><summary>核对信息 · 依据、归属和分歧</summary><div class="audit-body">${audit}</div></details>`;
  }
  function showAction(index: number): void {
    const a = session.actions[index - 1];
    if (!a) return;
    el('action-detail').innerHTML =
      `<h2>动作 #${index}</h2><p>${esc(a.action.description)}</p><p>${a.assignment.target ? choose(a.assignment.target.id) : '未归属'}</p>${claim(a.assignment.rationale)}<p class="source mono">${esc(a.action.id)}</p>${a.events.length ? a.events.map((e) => `<details open><summary>${esc(e.kind)} · ${esc(e.timestamp ?? '')}</summary><p class="source mono">${esc(e.source.uri)} · ${esc(e.source.locator)}</p><p class="source mono">${esc(e.id)}</p>${e.text !== undefined ? `<pre>${esc(e.text)}</pre>` : ''}${e.payload !== undefined ? `<pre>${esc(JSON.stringify(e.payload, null, 2))}</pre>` : ''}</details>`).join('') : '<p class="muted">本次导出未附带该动作的原始事件。上方保留动作摘要、归属理由和证据定位。</p>'}`;
    const dialog = el<HTMLDialogElement>('action-dialog');
    if (!dialog.open) dialog.showModal();
  }
  const render = () => {
    renderTree();
    renderTable();
    renderDetail();
  };
  function switchSession(index: number): void {
    session = data.sessions[index]!;
    nodes = new Map(session.nodes.map((n) => [n.id, n]));
    if (!states.has(session.id))
      states.set(session.id, {
        selected: session.roots[0] ?? session.nodes[0]?.id ?? '',
        collapsed: new Set(session.nodes.filter((n) => !n.expanded).map((n) => n.id)),
      });
    el('meta').textContent =
      `${session.nodes.filter((n) => n.goal).length} 个目标 · ${session.constraints.length} 条约束 · ${session.actions.length} 个动作 · 修订 ${session.revision}`;
    el('identity').textContent = `${data.runId} / ${session.id}`;
    render();
    renderActions();
  }
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const action = target?.closest<HTMLElement>('[data-action]');
    if (action) {
      showAction(Number(action.dataset.action));
      return;
    }
    const toggler = target?.closest<HTMLElement>('[data-toggle]');
    if (toggler) {
      const id = toggler.dataset.toggle!;
      if (state().collapsed.has(id)) state().collapsed.delete(id);
      else state().collapsed.add(id);
      render();
      return;
    }
    const selected = target?.closest<HTMLElement>('[data-node]');
    if (selected) {
      const id = selected.dataset.node!;
      state().selected = id;
      let parent = node(id).goal?.parentId;
      while (parent) {
        state().collapsed.delete(parent);
        parent = node(parent).goal?.parentId;
      }
      el<HTMLDialogElement>('action-dialog').close();
      render();
      el('detail').scrollTop = 0;
    }
  });
  el('expand').addEventListener('click', () => {
    state().collapsed.clear();
    render();
  });
  el('collapse').addEventListener('click', () => {
    state().collapsed = new Set(
      session.nodes.filter((n) => !session.roots.includes(n.id)).map((n) => n.id),
    );
    render();
  });
  el('reset').addEventListener('click', () => {
    state().collapsed = new Set(session.nodes.filter((n) => !n.expanded).map((n) => n.id));
    render();
  });
  el('close-action').addEventListener('click', () =>
    el<HTMLDialogElement>('action-dialog').close(),
  );
  el('search').addEventListener('input', renderActions);
  el('unknown').addEventListener('change', renderActions);
  const selector = el<HTMLSelectElement>('sessions');
  selector.innerHTML = data.sessions
    .map((s, i) => `<option value="${i}">${esc(s.id)}</option>`)
    .join('');
  selector.hidden = data.sessions.length < 2;
  selector.addEventListener('change', () => switchSession(Number(selector.value)));
  document.title = data.title;
  el('title').textContent = data.title;
  switchSession(0);
}
