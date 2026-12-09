/*!
 * 试演板 UI 层：渲染对账、指针拖拽、图层/日志、按钮接线，
 * 并暴露 window.__board / window.RehearsalBoard 自动化接口。
 */
(function () {
  'use strict';

  const Core = window.RehearsalCore;
  if (!Core) {
    document.body.innerHTML = '<p style="padding:24px">核心模块 src/core.js 未加载。</p>';
    return;
  }

  const engine = new Core.BoardEngine();

  const $ = (id) => document.getElementById(id) || document.querySelector(`[data-testid="${id}"]`);
  const els = {
    sourceList: $('source-list'),
    sampleCount: $('sample-count'),
    sampleChecksum: $('sample-checksum'),
    samplePlans: $('sample-plans'),
    canvas: $('board-canvas'),
    viewport: $('board-viewport'),
    preview: $('copy-preview'),
    previewName: $('preview-name'),
    previewMeta: $('preview-meta'),
    previewFill: $('preview-fill'),
    previewCount: $('preview-count'),
    cpStatus: $('cp-status-text'),
    intentSource: $('intent-source'),
    nameInput: $('copy-name-input'),
    modeGroup: $('mode-group'),
    modeBtns: Array.from(document.querySelectorAll('.mode-btn')),
    badge: $('status-badge'),
    roundId: $('round-id-text'),
    roundMode: $('round-mode-text'),
    batchCount: $('batch-count'),
    fragmentCount: $('fragment-count'),
    checksumLine: $('checksum-line'),
    progress: $('progress'),
    progressFill: $('progress-fill'),
    progressPct: $('progress-pct'),
    interruptBox: $('interrupt-box'),
    actionHint: $('action-hint'),
    btnStart: $('btn-start'),
    btnPause: $('btn-pause'),
    btnResume: $('btn-resume'),
    btnStall: $('btn-stall'),
    btnCancel: $('btn-cancel'),
    btnConfirm: $('btn-confirm'),
    btnBench: $('btn-bench'),
    perfResult: $('perf-result'),
    netIndicator: $('net-indicator'),
    netText: $('net-text'),
    layerList: $('layer-list'),
    eventLog: $('event-log')
  };

  const STATUS_TEXT = {
    intent: '待发起',
    receiving: '正在传入',
    paused: '已暂停 · 可续收',
    stalled: '网络暂歇 · 待恢复',
    complete: '已收齐 · 待确认',
    confirmed: '已确认 · 副本入板',
    cancelled: '已放弃 · 本轮取消'
  };
  const MODE_TEXT = { byte: '单字节', septet: '每7字节', segment: '整段' };
  const LANE_COLORS = { A: '#6366f1', B: '#0d9488', C: '#d97706' };
  const LOG_CATEGORY = {
    'round:start': ['log-cat-start', 'START'],
    'round:pause': ['log-cat-pause', 'PAUSE'],
    'round:resume': ['log-cat-resume', 'RESUME'],
    'network:stall': ['log-cat-stall', 'NET-STALL'],
    'network:resume': ['log-cat-resume-net', 'NET-RESUME'],
    'round:complete': ['log-cat-complete', 'COMPLETE'],
    'round:cancel': ['log-cat-cancel', 'USER-CANCEL'],
    'round:confirm': ['log-cat-confirm', 'CONFIRM'],
    'layer:reorder': ['log-cat-layer', 'LAYER'],
    'perf:benchmark': ['log-cat-perf', 'BENCH'],
    'board:ready': ['log-cat-ready', 'READY']
  };

  let rafPending = false;
  let draggingId = null;
  let benchRunning = false;
  const boardNodes = new Map();
  const layerRows = new Map();
  let lastBoardOrderKey = '';
  let logSignature = '';
  let sourceRowsBuilt = false;

  const pad2 = (n) => String(n).padStart(2, '0');
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };

  function scheduleSync() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      syncAll();
    });
  }

  function syncAll() {
    const state = engine.getState();
    syncSampleSpec(state);
    syncSourceList(state);
    syncBoard(state);
    syncIntent(state);
    syncLayers(state);
    syncLog(state);
  }

  // ---------- 样例规格 ----------
  function syncSampleSpec(state) {
    setText(els.sampleCount, String(state.sample.fragmentCount));
    setText(els.sampleChecksum, state.sample.canonicalChecksum);
    const plans = state.sample.modes.map((m) => {
      const n = Core.buildChunkPlan(state.sample.byteCount, m.key).length;
      return `${m.label} ${n}`;
    }).join(' · ');
    setText(els.samplePlans, plans);
  }

  // ---------- 源件列表（构建一次，之后只更新选中态） ----------
  function buildSourceList() {
    if (sourceRowsBuilt) return;
    sourceRowsBuilt = true;
    els.sourceList.innerHTML = '';
    for (const s of engine.sourceDefs) {
      const li = document.createElement('li');
      li.className = 'source-item';
      li.dataset.testid = 'source-item';
      li.dataset.sourceId = s.id;
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      li.setAttribute('aria-label', `选择源件 ${s.name}`);
      li.style.setProperty('--accent', s.accent);
      li.innerHTML =
        '<div class="source-main">' +
          '<div class="source-name">' + escapeHTML(s.name) + '</div>' +
          '<div class="source-sub">' + escapeHTML(s.subtitle) + '</div>' +
          '<div class="source-meta">' +
            `<span class="chip">${s.count} 片段</span>` +
            `<span class="chip mono-chip">${s.checksum.slice(0, 8)}</span>` +
            (s.primary ? '<span class="chip" style="background:#ede9fe;color:#6d28d9">默认样例</span>' : '') +
          '</div>' +
        '</div>';
      li.addEventListener('click', () => engine.selectSource(s.id));
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); engine.selectSource(s.id); }
      });
      els.sourceList.appendChild(li);
    }
  }

  function syncSourceList(state) {
    buildSourceList();
    for (const li of els.sourceList.children) {
      const id = li.dataset.sourceId;
      const selected = state.draft.sourceId === id;
      li.classList.toggle('is-selected', selected);
      li.dataset.selected = selected ? 'true' : 'false';
      li.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
  }

  // ---------- 台面物件 ----------
  function weaveHTML(obj) {
    const source = engine.getSource(obj.sourceId);
    if (!source || !source.fragments) return '';
    const n = 26;
    const step = Math.max(1, Math.floor(source.fragments.length / n));
    let bars = '';
    for (let i = 0; i < n; i++) {
      const f = source.fragments[Math.min(source.fragments.length - 1, i * step)];
      const color = LANE_COLORS[f.lane] || '#94a3b8';
      const h = 4 + Math.round((f.byte / 255) * 15);
      bars += `<i style="background:${color};height:${h}px"></i>`;
    }
    return `<span class="obj-weave" aria-hidden="true">${bars}</span>`;
  }

  function buildObjectNode(obj) {
    const node = document.createElement('article');
    node.className = `board-object kind-${obj.kind}`;
    node.dataset.testid = 'board-object';
    node.dataset.objId = obj.id;
    node.dataset.kind = obj.kind;
    node.style.setProperty('--accent', obj.accent || '#6366f1');
    node.style.width = obj.w + 'px';
    node.style.height = obj.h + 'px';
    const tagText = obj.kind === 'source' ? '源件 · 保留' : '副本 · 可移动';
    const check = obj.kind === 'copy'
      ? `<span class="obj-check good">✓ ${obj.checksum.slice(0, 8)}</span>`
      : `<span class="obj-check">${obj.checksum.slice(0, 8)}</span>`;
    node.innerHTML =
      '<span class="obj-accent" aria-hidden="true"></span>' +
      '<header class="obj-head">' +
        `<span class="obj-no" data-role="obj-no">No.${pad2(obj.objNo)}</span>` +
        `<span class="obj-kind-tag">${tagText}</span>` +
      '</header>' +
      `<h3 class="obj-name" title="${escapeAttr(obj.name)}">${escapeHTML(obj.name)}</h3>` +
      `<p class="obj-sub">${escapeHTML(obj.subtitle || '')}</p>` +
      weaveHTML(obj) +
      '<footer class="obj-foot">' + check +
        '<span class="obj-drag-hint">⠿ 拖动移动</span>' +
      '</footer>';
    return node;
  }

  function updateObjectNode(node, obj) {
    node.dataset.objNo = String(obj.objNo);
    node.classList.toggle('is-selected', engine.selectedId === obj.id);
    const no = node.querySelector('[data-role="obj-no"]');
    if (no) setText(no, `No.${pad2(obj.objNo)}`);
    node.style.zIndex = String(obj.objNo);
    node.style.setProperty('--accent', obj.accent || '#6366f1');
  }

  function syncBoard(state) {
    const seen = new Set();
    for (const obj of state.objects) {
      seen.add(obj.id);
      let node = boardNodes.get(obj.id);
      if (!node) {
        node = buildObjectNode(obj);
        boardNodes.set(obj.id, node);
        els.canvas.appendChild(node);
      }
      updateObjectNode(node, obj);
      if (draggingId !== obj.id) {
        node.style.transform = `translate(${obj.x}px, ${obj.y}px)`;
      }
    }
    for (const [id, node] of Array.from(boardNodes)) {
      if (!seen.has(id)) {
        node.remove();
        boardNodes.delete(id);
      }
    }
    const orderKey = state.layerOrder.join('>');
    if (orderKey !== lastBoardOrderKey) {
      lastBoardOrderKey = orderKey;
      for (const id of state.layerOrder) {
        const n = boardNodes.get(id);
        if (n) els.canvas.appendChild(n);
      }
      els.canvas.appendChild(els.preview);
    }
    syncPreview(state);
  }

  function syncPreview(state) {
    const cancelledLast = (() => {
      const last = state.rounds.length ? state.rounds[state.rounds.length - 1] : null;
      return last && last.status === 'cancelled' ? last : null;
    })();
    const r = state.activeRound || cancelledLast;
    if (r) {
      els.preview.dataset.roundId = r.id;
      els.preview.dataset.status = r.status;
      els.preview.dataset.mode = r.mode;
      els.preview.style.transform = `translate(${r.preview.x}px, ${r.preview.y}px)`;
      setText(els.previewName, r.copyName);
      setText(els.previewMeta, `${r.sourceName} · ${r.modeLabel} · ${r.totalBatches} 批`);
      const pct = Math.round(r.progress * 100);
      els.previewFill.style.width = pct + '%';
      setText(els.previewCount, `${r.receivedBytes} / ${r.totalBytes} 字节 · ${pct}%`);
      setText(els.cpStatus, STATUS_TEXT[r.status] || r.status);
      return;
    }
    const src = state.sources.find((s) => s.id === state.draft.sourceId) || state.sources[0];
    const planCount = Core.buildChunkPlan(src.count, state.draft.mode).length;
    const p = state.draftPreview;
    els.preview.dataset.roundId = '';
    els.preview.dataset.status = 'intent';
    els.preview.dataset.mode = state.draft.mode;
    els.preview.style.transform = `translate(${p.x}px, ${p.y}px)`;
    setText(els.previewName, state.draft.copyName || '未命名副本');
    setText(els.previewMeta, `${src.name} · ${MODE_TEXT[state.draft.mode]} · 计划 ${planCount} 批`);
    els.previewFill.style.width = '0%';
    setText(els.previewCount, `0 / ${src.count} 字节 · 待发起`);
    setText(els.cpStatus, STATUS_TEXT.intent);
  }

  // ---------- 右侧意图/本轮面板 ----------
  function lastRoundOf(state) {
    return state.rounds.length ? state.rounds[state.rounds.length - 1] : null;
  }

  function syncIntent(state) {
    const active = state.activeRound;
    const view = active || lastRoundOf(state);
    const source = state.sources.find((s) => s.id === state.draft.sourceId) || state.sources[0];
    const activeLive = !!active;

    setText(els.intentSource, `${source.name}（${source.subtitle}）`);

    if (document.activeElement !== els.nameInput && els.nameInput.value !== state.draft.copyName) {
      els.nameInput.value = state.draft.copyName;
    }
    els.nameInput.disabled = activeLive;

    for (const btn of els.modeBtns) {
      const on = btn.dataset.mode === state.draft.mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.disabled = activeLive;
    }

    const badgeStatus = view ? view.status : 'intent';
    els.badge.dataset.status = badgeStatus;
    setText(els.badge, STATUS_TEXT[badgeStatus] || badgeStatus);

    const planCount = Core.buildChunkPlan(source.count, state.draft.mode).length;
    setText(els.roundId, view ? view.id : '—');
    setText(els.roundMode, view ? `${view.modeLabel}（${view.mode}）` : `${MODE_TEXT[state.draft.mode]}（${state.draft.mode}）`);
    setText(els.batchCount, view ? `${view.appliedBatches} / ${view.totalBatches}` : `0 / ${planCount}`);
    setText(els.fragmentCount, view ? `${view.receivedBytes} / ${view.totalBytes}` : `0 / ${source.count}`);
    if (view && view.checksum) {
      setText(els.checksumLine, `${view.checksum} ${view.verified ? '✓ 一致' : '✗ 不一致'}`);
    } else {
      setText(els.checksumLine, `源件 ${source.checksum}`);
    }

    const pct = view ? Math.round(view.progress * 100) : 0;
    els.progressFill.style.width = pct + '%';
    els.progressFill.classList.toggle('is-live', !!(active && active.status === 'receiving'));
    setText(els.progressPct, pct + '%');
    els.progress.setAttribute('aria-valuenow', String(view ? view.receivedBytes : 0));

    renderInterrupts(view);

    els.btnStart.disabled = activeLive;
    els.btnPause.disabled = !(active && (active.status === 'receiving' || active.status === 'stalled'));
    els.btnResume.disabled = !(active && active.status === 'paused');
    els.btnStall.disabled = !(active && active.status === 'receiving');
    els.btnCancel.disabled = !active;
    els.btnConfirm.disabled = !(active && active.status === 'complete');

    els.netIndicator.dataset.net = state.netState;
    setText(els.netText, state.netState === 'stall' ? '模拟网络暂歇' : '模拟网络正常');

    if (state.perf.lastBenchmark) renderPerf(state.perf.lastBenchmark);

    els.actionHint.textContent = hintFor(active, view);
  }

  function hintFor(active, view) {
    if (active) {
      switch (active.status) {
        case 'receiving': return '片段正在按所选粒度重演入轮；可暂停后续收同一轮，也可注入一次网络暂歇观察可恢复中断。';
        case 'paused': return '本轮已暂停，进度保留。点击「续收」从断点继续同一轮；重复点击不会新建轮次或副本。';
        case 'stalled': return '网络暂歇与用户取消不同：通道恢复后会自动续传，已收片段不丢失。';
        case 'complete': return '5000 片段已收齐且校验一致。点击「确认收下副本」，台面顶端将出现一个可独立拖动的副本。';
        default: return '本轮进行中。';
      }
    }
    if (view && view.status === 'cancelled') return '上一轮已被明确放弃（USER_CANCEL），未生成副本；源件完好。可重新发起一轮。';
    if (view && view.status === 'confirmed') return '副本已确认并加入图层顶端，可直接拖动；源件仍保留在原位。可继续发起下一轮。';
    return '选择源件与重演粒度后发起本轮；暂停可续收同一轮，网络暂歇会自动恢复，明确放弃则终止且不产生副本。收齐并确认后，副本才会作为独立物件落到台面上。';
  }

  function renderInterrupts(view) {
    const items = view && view.interrupts ? view.interrupts.slice(-3) : [];
    if (!items.length) {
      els.interruptBox.hidden = true;
      els.interruptBox.innerHTML = '';
      return;
    }
    els.interruptBox.hidden = false;
    els.interruptBox.innerHTML = items.map((it) => {
      const cat = it.kind === 'network-stall' ? 'interrupt-stall'
        : it.kind === 'user-cancel' ? 'interrupt-cancel' : 'interrupt-pause';
      const title = it.kind === 'network-stall' ? '网络暂歇（可恢复）'
        : it.kind === 'user-cancel' ? '明确取消（终态）' : '用户暂停（可续收）';
      const extra = it.durationMs ? ` · ${it.durationMs}ms` : '';
      return `<div class="interrupt-item ${cat}" data-interrupt-kind="${it.kind}">` +
        `<span><span class="ii-title">${title}${extra}</span>${escapeHTML(it.note || '')}</span></div>`;
    }).join('');
  }

  function renderPerf(r) {
    els.perfResult.textContent = `800 动作 · 清空 ${r.drainMs}ms · ${r.ratePerSecond}/s · ${r.ok ? '达标' : '未达标'}`;
    els.perfResult.className = 'perf-result ' + (r.ok ? 'ok' : 'bad');
  }

  // ---------- 图层列表 ----------
  const LAYER_ACTIONS = [
    { action: 'down', glyph: '↓', title: '下移一层（物件号 -1）' },
    { action: 'up', glyph: '↑', title: '上移一层（物件号 +1）' },
    { action: 'bottom', glyph: '⇤', title: '置底' },
    { action: 'top', glyph: '⇥', title: '置顶' }
  ];

  function syncLayers(state) {
    const signature = state.layerOrder.join('|') + '#' + state.objects.length;
    if (signature !== syncLayers._sig) {
      syncLayers._sig = signature;
      layerRows.clear();
      els.layerList.innerHTML = '';
      for (const obj of state.objects) {
        const li = document.createElement('li');
        li.className = `layer-item kind-${obj.kind}`;
        li.dataset.testid = 'layer-item';
        li.dataset.objId = obj.id;
        li.dataset.objNo = String(obj.objNo);
        li.innerHTML =
          `<span class="layer-no">No.${pad2(obj.objNo)}</span>` +
          `<span class="layer-name" title="${escapeAttr(obj.name)}">${escapeHTML(obj.name)}</span>` +
          `<span class="layer-kind">${obj.kind === 'source' ? '源' : '副本'}</span>` +
          '<span class="layer-actions">' +
            LAYER_ACTIONS.map((a) =>
              `<button type="button" class="layer-btn" data-layer-action="${a.action}" title="${a.title}" aria-label="${a.title}">${a.glyph}</button>`
            ).join('') +
          '</span>';
        els.layerList.appendChild(li);
        layerRows.set(obj.id, li);
      }
    }
    for (const obj of state.objects) {
      const li = layerRows.get(obj.id);
      if (!li) continue;
      li.dataset.objNo = String(obj.objNo);
      li.classList.toggle('is-selected', engine.selectedId === obj.id);
      const idx = state.layerOrder.indexOf(obj.id);
      const btns = li.querySelectorAll('.layer-btn');
      btns[0].disabled = idx === 0;          // down -> 更底
      btns[1].disabled = idx === state.layerOrder.length - 1; // up -> 更顶
      btns[2].disabled = idx === 0;
      btns[3].disabled = idx === state.layerOrder.length - 1;
    }
  }

  // ---------- 事件日志 ----------
  function syncLog(state) {
    const sig = state.log.length + ':' + (state.log.length ? state.log[state.log.length - 1].seq : 0);
    if (sig === logSignature) return;
    logSignature = sig;
    const nearBottom = els.eventLog.scrollHeight - els.eventLog.scrollTop - els.eventLog.clientHeight < 48;
    els.eventLog.innerHTML = state.log.slice(-80).map((e) => {
      const [cat, code] = LOG_CATEGORY[e.type] || ['', e.type.toUpperCase()];
      return `<li class="log-entry ${cat}" data-event-type="${e.type}">` +
        `<span class="log-clock">${escapeHTML(e.clock || '')}</span>` +
        `<span class="log-body"><span class="log-type">${escapeHTML(code)}</span>${escapeHTML(logText(e))}</span></li>`;
    }).join('');
    if (nearBottom) els.eventLog.scrollTop = els.eventLog.scrollHeight;
  }

  function logText(e) {
    switch (e.type) {
      case 'round:start':
        return `发起 ${e.roundId}｜副本名「${e.copyName}」｜${MODE_TEXT[e.mode] || e.mode}｜${e.batches} 批 / ${e.totalBytes} 字节`;
      case 'round:pause':
        return `用户暂停 ${e.roundId}｜保留 ${e.received} 字节，可续收同一轮`;
      case 'round:resume':
        return `续收同一轮 ${e.roundId}｜从 ${e.received} 字节继续`;
      case 'network:stall':
        return `网络暂歇 ${e.roundId}｜${e.durationMs}ms 通道无响应，进度保留（recoverable）`;
      case 'network:resume':
        return `网络恢复 ${e.roundId}｜${e.via === 'user-resume' ? '随用户续收恢复' : '自动续传'}`;
      case 'round:complete':
        return `收齐 ${e.received} 字节｜FNV-1a ${e.checksum} ${e.verified ? '校验一致' : '校验不一致'}`;
      case 'round:cancel':
        return `明确放弃 ${e.roundId}｜「${e.copyName}」终止（USER_CANCEL），不生成副本`;
      case 'round:confirm':
        return `确认入板 ${e.objId}｜物件号 No.${pad2(e.objNo)}｜「${e.name}」`;
      case 'layer:reorder':
        return `图层调整 ${e.objId} → No.${pad2(e.objNo)}（${e.action}）`;
      case 'perf:benchmark':
        return `受理 ${e.n} 短动作｜积压清空 ${e.drainMs}ms｜吞吐 ${e.ratePerSecond}/s｜${e.ok ? '满足预算' : '超出预算'}`;
      case 'board:ready':
        return `试演板就绪｜已载入 ${e.sourceCount} 个源件，默认样例 ${e.fragmentCount} 交错片段｜FNV-1a ${e.checksum}`;
      default:
        return e.type;
    }
  }

  function escapeHTML(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function escapeAttr(s) { return escapeHTML(s); }

  // ---------- 指针拖拽（副本/源件均可平面移动，不改图层） ----------
  els.canvas.addEventListener('pointerdown', (e) => {
    const node = e.target.closest('.board-object');
    if (!node) return;
    if (e.button !== undefined && e.button !== 0) return;
    const id = node.dataset.objId;
    engine.selectObject(id);
    const obj = engine.getObject(id);
    if (!obj) return;
    draggingId = id;
    node.classList.add('is-dragging');
    try { node.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
    const startX = e.clientX;
    const startY = e.clientY;
    const ox = obj.x;
    const oy = obj.y;
    let moved = false;

    function onMove(ev) {
      if (ev.pointerId !== e.pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      const maxX = Math.max(0, els.canvas.clientWidth - node.offsetWidth);
      const maxY = Math.max(0, els.canvas.clientHeight - node.offsetHeight);
      const nx = Math.round(clamp(ox + dx, 0, maxX));
      const ny = Math.round(clamp(oy + dy, 0, maxY));
      engine.moveObject(id, nx, ny);
      node.style.transform = `translate(${nx}px, ${ny}px)`;
    }
    function onUp(ev) {
      if (ev.pointerId !== e.pointerId) return;
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', onUp);
      node.removeEventListener('pointercancel', onUp);
      node.classList.remove('is-dragging');
      try { node.releasePointerCapture(e.pointerId); } catch (_) { /* noop */ }
      draggingId = null;
      if (!moved) engine.selectObject(id);
      scheduleSync();
    }
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', onUp);
    node.addEventListener('pointercancel', onUp);
    e.preventDefault();
  });

  // 键盘微调选中物件
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
    if (!engine.selectedId) return;
    const step = e.shiftKey ? 24 : 4;
    const o = engine.getObject(engine.selectedId);
    if (!o) return;
    let dx = 0, dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    const maxX = Math.max(0, els.canvas.clientWidth - o.w);
    const maxY = Math.max(0, els.canvas.clientHeight - o.h);
    engine.moveObject(o.id, Math.round(clamp(o.x + dx, 0, maxX)), Math.round(clamp(o.y + dy, 0, maxY)));
  });

  // ---------- 控件接线 ----------
  els.modeGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-btn');
    if (!btn || btn.disabled) return;
    engine.setMode(btn.dataset.mode);
  });
  els.nameInput.addEventListener('input', () => engine.setCopyName(els.nameInput.value));
  els.btnStart.addEventListener('click', () => { engine.startRound(); });
  els.btnPause.addEventListener('click', () => engine.pauseRound());
  els.btnResume.addEventListener('click', () => engine.resumeRound());
  els.btnStall.addEventListener('click', () => engine.simulateStall());
  els.btnCancel.addEventListener('click', () => engine.cancelRound());
  els.btnConfirm.addEventListener('click', () => {
    try { engine.confirmRound(); } catch (err) { console.error('[confirm]', err); }
  });
  els.layerList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-layer-action]');
    const li = e.target.closest('.layer-item');
    if (!li) return;
    const id = li.dataset.objId;
    if (btn) {
      e.stopPropagation();
      engine.moveLayer(id, btn.dataset.layerAction);
    } else {
      engine.selectObject(id);
    }
  });
  els.btnBench.addEventListener('click', async () => {
    if (benchRunning) return;
    benchRunning = true;
    els.btnBench.disabled = true;
    els.perfResult.textContent = '压测中…';
    els.perfResult.className = 'perf-result';
    try {
      const r = await engine.benchmarkActions(800);
      renderPerf(r);
    } catch (err) {
      els.perfResult.textContent = '压测失败';
      els.perfResult.className = 'perf-result bad';
      console.error(err);
    } finally {
      benchRunning = false;
      els.btnBench.disabled = false;
    }
  });

  engine.on('change', scheduleSync);
  engine.on('log', scheduleSync);
  engine.on('batch', scheduleSync);

  // ---------- 自动化 / 验收 API ----------
  const api = {
    version: Core.VERSION,
    core: Core,
    engine: engine,
    getState: () => engine.getState(),
    selectSource: (id) => engine.selectSource(id),
    selectObject: (id) => engine.selectObject(id),
    setCopyName: (name) => engine.setCopyName(name),
    setMode: (mode) => engine.setMode(mode),
    startRound: (opts) => engine.startRound(opts),
    pauseRound: (id) => engine.pauseRound(id),
    resumeRound: (id) => engine.resumeRound(id),
    cancelRound: (id) => engine.cancelRound(id),
    confirmRound: (id) => engine.confirmRound(id),
    simulateStall: (id, opts) => engine.simulateStall(id, opts),
    resolveStall: (id) => engine.resolveStall(id),
    runToCompletion: (id) => engine.fastForward(id),
    fastForward: (id) => engine.fastForward(id),
    waitForRound: (id, statuses, timeoutMs) => engine.waitForRound(id, statuses, timeoutMs),
    moveObject: (id, x, y) => engine.moveObject(id, x, y),
    moveLayer: (id, action) => engine.moveLayer(id, action),
    benchmarkActions: (n) => engine.benchmarkActions(n),
    on: (type, fn) => engine.on(type, fn),
    reset: () => {
      engine.reset();
      boardNodes.forEach((node) => node.remove());
      boardNodes.clear();
      layerRows.clear();
      syncLayers._sig = '';
      logSignature = '';
      lastBoardOrderKey = '';
      syncAll();
      return engine.getState();
    }
  };
  window.__board = api;
  window.RehearsalBoard = api;

  syncAll();
  // 便于控制台与自动化观察启动状态
  if (typeof console !== 'undefined') {
    console.log('[试演板] ready — window.__board 可用；样例 5000 片段，校验', engine.sourceDefs[0].checksum);
  }
})();
