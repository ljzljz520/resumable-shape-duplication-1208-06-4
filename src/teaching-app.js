/*!
 * 讲义分发后台 UI 层：母版清单、三组回执看板、断线/重连控制、
 * 消息流任意分包对账与 P95 压测；暴露 window.__teaching 自动化接口。
 */
(function () {
  'use strict';

  const Core = window.TeachingCore;
  if (!Core) {
    document.body.innerHTML = '<p style="padding:24px">核心模块 src/teaching.js 未加载。</p>';
    return;
  }

  const $ = (id) => document.getElementById(id) || document.querySelector(`[data-testid="${id}"]`);
  const els = {
    masterList: $('master-list'),
    groupGrid: $('group-grid'),
    quotaText: $('quota-text'),
    groupSelect: $('group-select'),
    imageSelect: $('image-select'),
    btnPack: $('btn-pack'),
    btnReceiveAll: $('btn-receive-all'),
    btnOffline: $('btn-offline'),
    btnReconnect: $('btn-reconnect'),
    btnPackAll: $('btn-pack-all'),
    btnRunScenario: $('btn-run-scenario'),
    btnReset: $('btn-reset'),
    btnBench: $('btn-bench'),
    benchResult: $('bench-result'),
    chunkMode: $('chunk-mode'),
    btnStreamRun: $('btn-stream-run'),
    streamStatus: $('stream-status'),
    streamReport: $('stream-report'),
    eventLog: $('event-log')
  };

  const STATUS_TEXT = {
    pending: '待补',
    delivered: '已实发',
    unreadable: '打不开'
  };
  const LOG_CODE = {
    'image:approve': ['APPROVE', '母版签准'],
    'image:reapprove': ['APPROVE', '母版重签'],
    'copy:pack': ['PACK', '打包分发'],
    'copy:dedupe': ['PACK', '打包幂等'],
    'receipt:confirm': ['RECEIPT', '确认领取'],
    'receipt:unreadable': ['RECEIPT', '原图打不开'],
    'receipt:dedupe': ['RECEIPT', '回执幂等'],
    'group:offline': ['NET', '小组断线'],
    'group:reconnect': ['NET', '网络连回'],
    'perf:benchmark': ['PERF', '并发压测']
  };

  let engine = new Core.HandoutEngine();
  let rafPending = false;

  const escapeHTML = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function scheduleSync() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false; // 先复位，保证回调内再次触发调度不会被去重标志吞掉
      syncAll();
      if (typeof window.__onTeachingRendered === 'function') {
        try { window.__onTeachingRendered(); } catch (_) { /* 测试钩子异常不影响页面 */ }
      }
    });
  }

  function syncAll() {
    const st = engine.getState();
    renderMasters(st);
    renderGroups(st);
    renderLog(st);
  }

  // ---------------- 母版清单 ----------------

  function renderMasters(st) {
    if (els.imageSelect.options.length !== st.images.length) {
      els.imageSelect.innerHTML = st.images
        .map((im) => `<option value="${im.imageId}">${escapeHTML(im.imageName)}（${im.readable ? '可打开' : '打不开'}）</option>`)
        .join('');
    }
    els.masterList.innerHTML = st.images.map((im) => `
      <li class="t-master-item ${im.readable ? 'is-readable' : 'is-unreadable'}" data-image-id="${im.imageId}">
        <div class="t-master-name" title="${escapeAttr(im.imageName)}">${escapeHTML(im.imageName)}</div>
        <div class="t-master-meta">
          <span class="t-chip t-chip-mono">${escapeHTML(im.checksum)}</span>
          <span class="t-chip ${im.readable ? 't-chip-ok' : 't-chip-bad'}">
            ${im.readable ? '原图可打开' : '原图打不开'}
          </span>
        </div>
      </li>`).join('');
  }

  function escapeAttr(s) { return escapeHTML(s); }

  // ---------------- 三组看板 ----------------

  function renderGroups(st) {
    if (els.groupGrid.children.length !== st.groups.length) {
      els.groupGrid.innerHTML = st.groups.map((g) => `
        <article class="t-group-card" data-group-id="${g.groupId}" data-testid="group-card">
          <header class="t-group-head">
            <div>
              <h3>${escapeHTML(g.label)} <span class="t-group-id mono">${g.groupId}</span></h3>
              <p class="t-group-sub" data-role="conn">—</p>
            </div>
            <span class="t-conn-badge" data-role="conn-badge">—</span>
          </header>
          <div class="t-group-stats">
            <div class="t-stat"><b data-role="delivered">0</b><span>实发份数</span></div>
            <div class="t-stat"><b data-role="receipts">0</b><span>收到回执</span></div>
            <div class="t-stat"><b data-role="pending">0</b><span>待补份数</span></div>
          </div>
          <div class="t-handouts" data-role="handouts"></div>
        </article>`).join('');
    }

    for (const g of st.groups) {
      const card = els.groupGrid.querySelector(`[data-group-id="${g.groupId}"]`);
      card.dataset.online = String(g.online);
      card.querySelector('[data-role="conn"]').textContent =
        g.online ? `在线 · 重连 ${g.reconnects} 次` : '断线中 · 缺份挂待补';
      const badge = card.querySelector('[data-role="conn-badge"]');
      badge.textContent = g.online ? '在线' : '断线';
      badge.dataset.online = String(g.online);

      card.querySelector('[data-role="delivered"]').textContent = String(g.deliveredCount);
      card.querySelector('[data-role="receipts"]').textContent = String(g.receiptCount);
      card.querySelector('[data-role="pending"]').textContent = String(g.pendingCount);

      card.querySelector('[data-role="handouts"]').innerHTML = g.handouts.map((h) => `
        <div class="t-handout" data-testid="handout" data-readable="${h.sourceReadable}">
          <div class="t-handout-head">
            <span class="t-handout-name" title="${escapeAttr(h.imageName)}">${escapeHTML(h.imageName)}</span>
            <span class="t-handout-count mono">${h.delivered}/${h.copies}</span>
          </div>
          <div class="t-slot-grid" data-testid="slot-grid">
            ${h.items.map((it) => `<i class="t-slot t-slot-${it.status}" title="副本 ${it.copyIndex} · ${STATUS_TEXT[it.status]}"></i>`).join('')}
          </div>
        </div>`).join('');
    }
  }

  // ---------------- 事件记录 ----------------

  function renderLog(st) {
    const nearBottom = els.eventLog.scrollHeight - els.eventLog.scrollTop - els.eventLog.clientHeight < 40;
    els.eventLog.innerHTML = st.log.slice(-90).map((e) => {
      const [code, label] = LOG_CODE[e.type] || [e.type.toUpperCase(), e.type];
      return `<li class="t-log-item t-log-${e.type.split(':')[0]}" data-event-type="${e.type}">
        <span class="t-log-code">${code}</span>
        <span class="t-log-label">${label}</span>
        <span class="t-log-body">${escapeHTML(logDetail(e))}</span>
      </li>`;
    }).join('');
    if (nearBottom) els.eventLog.scrollTop = els.eventLog.scrollHeight;
  }

  function logDetail(e) {
    switch (e.type) {
      case 'image:approve':
      case 'image:reapprove':
        return `${e.imageId} 原图${e.readable ? '可打开' : '打不开'}`;
      case 'copy:pack':
      case 'copy:dedupe':
        return `${e.groupId} ← ${e.imageId} × ${e.copies} 份`;
      case 'receipt:confirm':
        return `#${e.seq} ${e.groupId} ${e.imageId}[${e.copyIndex}] 已实发`;
      case 'receipt:unreadable':
        return `${e.groupId} ${e.imageId}[${e.copyIndex}] 打不开原图，不计实发`;
      case 'receipt:dedupe':
        return `${e.groupId} ${e.imageId}[${e.copyIndex}] 重复回执已跳过`;
      case 'group:offline':
        return `${e.groupId} 中途断线，缺份只挂本组待补`;
      case 'group:reconnect':
        return `${e.groupId} 网络连回，待补 ${e.missingCount} 份，只补缺份`;
      case 'perf:benchmark':
        return `n=${e.n} P95=${e.p95Ms}ms P99=${e.p99Ms}ms ${e.ok ? '达标' : '未达标'}`;
      default:
        return JSON.stringify(e);
    }
  }

  // ---------------- 业务动作 ----------------

  function selectedGroup() { return els.groupSelect.value; }
  function selectedImage() { return els.imageSelect.value; }

  function ensureImage() {
    const imageId = selectedImage();
    if (!engine.images.has(imageId)) throw new Error('请先选择已签准母版');
    return imageId;
  }

  function packSelected() {
    const imageId = ensureImage();
    engine.copy({
      type: 'copy', imageId: imageId, imageName: imageId,
      targetGroup: selectedGroup(), copies: Core.COPIES_PER_GROUP, reason: '课堂分发'
    });
    scheduleSync();
  }

  function receiveAllSelected() {
    const imageId = ensureImage();
    const groupId = selectedGroup();
    const image = engine.images.get(imageId);
    const group = engine.groupState.get(groupId);
    const handout = group.handouts.get(imageId);
    if (!handout) throw new Error('该组尚未打包此母版');
    let seq = engine.receiptSeq;
    for (const item of handout.items.values()) {
      if (item.status === 'delivered') continue;
      seq += 1;
      engine.receipt({
        type: 'receipt', groupId: groupId, imageId: imageId,
        copyIndex: item.copyIndex, seq: seq, openable: image.readable
      });
    }
    scheduleSync();
  }

  function packAllGroups() {
    for (const im of engine.images.values()) {
      for (const gid of Core.GROUPS) {
        engine.copy({
          type: 'copy', imageId: im.imageId, imageName: im.imageName,
          targetGroup: gid, copies: Core.COPIES_PER_GROUP, reason: '课堂分发'
        });
      }
    }
    scheduleSync();
  }

  function runFullScenario() {
    const records = Core.buildScenarioStream();
    engine.ingest(records);
    scheduleSync();
  }

  function resetEngine() {
    engine = new Core.HandoutEngine();
    bindEngineLogs();
    bootstrapMasters();
    els.benchResult.textContent = '待压测 · P95 预算 160ms';
    els.benchResult.className = 't-bench-result';
    els.streamStatus.textContent = '未运行';
    els.streamReport.innerHTML = '';
    scheduleSync();
  }

  function bindEngineLogs() {
    engine.on('log', scheduleSync);
  }

  function bootstrapMasters() {
    for (const im of Core.buildApprovedImages()) {
      engine.approve({ type: 'approve', ...im });
    }
    els.quotaText.textContent = String(Core.COPIES_PER_GROUP);
  }

  // ---------------- 消息流分包对账 ----------------

  function buildScenarioBytes() {
    return Core.encodeStream(Core.buildScenarioStream());
  }

  function baselineParse(bytes) {
    const parser = new Core.StreamParser();
    parser.push(bytes);
    parser.flush();
    return parser;
  }

  async function runStreamCheck() {
    const mode = els.chunkMode.value;
    const bytes = buildScenarioBytes();
    const base = baselineParse(bytes);
    const baseEngine = new Core.HandoutEngine();
    baseEngine.ingest(base.records);
    const baseSeq = baseEngine.getConfirmedSequence();
    const baseCounts = baseEngine.getDeliveredCounts();

    const t0 = performance.now();
    const parser = new Core.StreamParser();
    if (mode === 'whole') {
      parser.push(bytes);
      parser.flush();
    } else if (mode === 'byte') {
      for (let i = 0; i < bytes.length; i++) parser.push(bytes.subarray(i, i + 1));
      parser.flush();
    } else if (mode === 'random') {
      let pos = 0;
      const rng = Core.mulberry32(20261209);
      while (pos < bytes.length) {
        const step = 1 + Math.floor(rng() * 17);
        parser.push(bytes.subarray(pos, Math.min(bytes.length, pos + step)));
        pos += step;
      }
      parser.flush();
    } else if (mode === 'split') {
      // 全量切点校验，逐点比对（耗时较长，给个进度状态）
      let checked = 0;
      for (let pos = 0; pos <= bytes.length; pos++) {
        const p = new Core.StreamParser();
        p.push(bytes.subarray(0, pos));
        p.push(bytes.subarray(pos));
        p.flush();
        if (JSON.stringify(p.records) !== JSON.stringify(base.records)) {
          throw new Error('切点 ' + pos + ' 记录不一致');
        }
        const eng = new Core.HandoutEngine();
        eng.ingest(p.records);
        if (JSON.stringify(eng.getConfirmedSequence()) !== JSON.stringify(baseSeq) ||
            JSON.stringify(eng.getDeliveredCounts()) !== JSON.stringify(baseCounts)) {
          throw new Error('切点 ' + pos + ' 引擎结果不一致');
        }
        checked++;
        if (pos % 2000 === 0) {
          els.streamStatus.textContent = '全量切点校验中… ' + pos + '/' + bytes.length;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      const ms = (performance.now() - t0).toFixed(1);
      renderStreamReport({
        mode: mode, bytes: bytes.length, cutPoints: checked, parseErrors: 0,
        records: base.records.length, confirmed: baseSeq.length,
        counts: baseCounts, elapsedMs: ms, identical: true
      });
      return;
    }

    const testEngine = new Core.HandoutEngine();
    testEngine.ingest(parser.records);
    const identical =
      parser.records.length === base.records.length &&
      JSON.stringify(parser.records) === JSON.stringify(base.records) &&
      JSON.stringify(testEngine.getConfirmedSequence()) === JSON.stringify(baseSeq) &&
      JSON.stringify(testEngine.getDeliveredCounts()) === JSON.stringify(baseCounts);
    renderStreamReport({
      mode: mode, bytes: bytes.length, parseErrors: parser.errors.length,
      records: parser.records.length, confirmed: testEngine.getConfirmedSequence().length,
      counts: testEngine.getDeliveredCounts(),
      elapsedMs: (performance.now() - t0).toFixed(2), identical: identical
    });
  }

  function renderStreamReport(r) {
    els.streamStatus.textContent = r.identical ? '对账一致 ✓' : '对账不一致 ✗';
    els.streamStatus.dataset.ok = String(r.identical);
    const modeLabel = { byte: '单字节', random: '随机 1-17B', split: '每点切两包', whole: '整串' }[r.mode];
    els.streamReport.innerHTML = `
      <div class="t-report-row"><span>分包策略</span><b>${modeLabel}</b></div>
      <div class="t-report-row"><span>消息流字节</span><b class="mono">${r.bytes}</b></div>
      <div class="t-report-row"><span>解析记录</span><b class="mono">${r.records}</b></div>
      <div class="t-report-row"><span>解析错误</span><b class="mono">${r.parseErrors}</b></div>
      <div class="t-report-row"><span>已确认序列长度</span><b class="mono">${r.confirmed}</b></div>
      <div class="t-report-row"><span>三组实发</span><b class="mono">${Object.values(r.counts).join(' / ')}</b></div>
      ${r.cutPoints ? `<div class="t-report-row"><span>校验切点</span><b class="mono">${r.cutPoints}</b></div>` : ''}
      <div class="t-report-row"><span>耗时</span><b class="mono">${r.elapsedMs} ms</b></div>
      <div class="t-report-row"><span>与整串解析</span><b class="${r.identical ? 't-ok' : 't-bad'}">${r.identical ? '分毫不差' : '存在差异'}</b></div>`;
  }

  // ---------------- 压测 ----------------

  async function runBenchmark() {
    els.btnBench.disabled = true;
    els.benchResult.textContent = '压测中…';
    try {
      const report = await engine.benchmarkConcurrency(200);
      els.benchResult.textContent =
        `200 并发 · P50 ${report.p50Ms}ms · P95 ${report.p95Ms}ms · P99 ${report.p99Ms}ms · ${report.ok ? '达标' : '未达标'}`;
      els.benchResult.className = 't-bench-result ' + (report.ok ? 'is-ok' : 'is-bad');
      scheduleSync();
    } catch (err) {
      els.benchResult.textContent = '压测失败：' + err.message;
      els.benchResult.className = 't-bench-result is-bad';
      console.error(err);
    } finally {
      els.btnBench.disabled = false;
    }
  }

  // ---------------- 事件接线 ----------------

  els.btnPack.addEventListener('click', () => tryAction(packSelected));
  els.btnReceiveAll.addEventListener('click', () => tryAction(receiveAllSelected));
  els.btnOffline.addEventListener('click', () => { engine.markOffline(selectedGroup()); scheduleSync(); });
  els.btnReconnect.addEventListener('click', () => { engine.reconnect(selectedGroup()); scheduleSync(); });
  els.btnPackAll.addEventListener('click', () => tryAction(packAllGroups));
  els.btnRunScenario.addEventListener('click', () => tryAction(runFullScenario));
  els.btnReset.addEventListener('click', resetEngine);
  els.btnBench.addEventListener('click', runBenchmark);
  els.btnStreamRun.addEventListener('click', () => {
    els.btnStreamRun.disabled = true;
    els.streamStatus.textContent = '运行中…';
    Promise.resolve()
      .then(runStreamCheck)
      .catch((err) => {
        els.streamStatus.textContent = '对账失败 ✗';
        els.streamStatus.dataset.ok = 'false';
        els.streamReport.innerHTML = `<div class="t-report-row"><span>错误</span><b class="t-bad">${escapeHTML(err.message)}</b></div>`;
        console.error(err);
      })
      .finally(() => { els.btnStreamRun.disabled = false; });
  });

  function tryAction(fn) {
    try { fn(); } catch (err) {
      console.error('[teaching]', err);
      els.streamStatus.textContent = '动作被拒：' + err.message;
      els.streamStatus.dataset.ok = 'false';
    }
  }

  // ---------------- 自动化 API ----------------

  window.__teaching = {
    core: Core,
    getEngine: () => engine,
    getState: () => engine.getState(),
    pack: (groupId, imageId) => engine.copy({
      type: 'copy', imageId: imageId, imageName: imageId,
      targetGroup: groupId, copies: Core.COPIES_PER_GROUP, reason: '课堂分发'
    }),
    receive: (groupId, imageId, copyIndex, openable) => engine.receipt({
      type: 'receipt', groupId: groupId, imageId: imageId,
      copyIndex: copyIndex, seq: engine.receiptSeq + 1, openable: openable !== false
    }),
    receiveAll: (groupId, imageId) => {
      const image = engine.images.get(imageId);
      const handout = engine.groupState.get(groupId).handouts.get(imageId);
      for (const item of handout.items.values()) {
        if (item.status === 'delivered') continue;
        engine.receipt({
          type: 'receipt', groupId: groupId, imageId: imageId,
          copyIndex: item.copyIndex, seq: engine.receiptSeq + 1, openable: image.readable
        });
      }
      scheduleSync();
    },
    markOffline: (groupId) => engine.markOffline(groupId),
    reconnect: (groupId) => engine.reconnect(groupId),
    runScenario: () => engine.ingest(Core.buildScenarioStream()),
    benchmark: (n, workMs) => engine.benchmarkConcurrency(n || 200, workMs || 0),
    streamCheck: runStreamCheck,
    reset: resetEngine
  };

  bootstrapMasters();
  bindEngineLogs();
  syncAll();
  console.log('[讲义后台] ready — window.__teaching 可用；三组配额', Core.COPIES_PER_GROUP, '份/母版');
})();
