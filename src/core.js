/*!
 * 试演板核心（无 DOM 依赖，可在浏览器经典脚本与 Node CommonJS 中直接使用）
 * 负责：5000 交错片段样例、三种重演分片、短动作队列、本轮状态机、图层顺序与物件号。
 */
(function (root, factory) {
  const Core = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Core;
  } else {
    root.RehearsalCore = Core;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const VERSION = '1.0.0';
  const SAMPLE_FRAGMENT_COUNT = 5000;
  const LANES = ['A', 'B', 'C'];

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 生成 count 个交错片段：序号 i 按 lane = i % laneCount 交错进入不同通道，
   * 每个片段携带一个确定字节。seq 顺序即重演顺序。
   */
  function buildFragments(count, seed, laneCount) {
    count = count || SAMPLE_FRAGMENT_COUNT;
    seed = seed == null ? 20261209 : seed;
    laneCount = laneCount || 3;
    const rngs = [];
    for (let l = 0; l < laneCount; l++) {
      rngs.push(mulberry32((seed + l * 0x9e3779b1) >>> 0));
    }
    const laneSeqCounters = new Array(laneCount).fill(0);
    const fragments = new Array(count);
    for (let i = 0; i < count; i++) {
      const lane = i % laneCount;
      const laneSeq = laneSeqCounters[lane];
      laneSeqCounters[lane] += 1;
      fragments[i] = {
        seq: i,
        lane: LANES[lane] || String(lane),
        laneSeq: laneSeq,
        byte: rngs[lane]() & 0xff
      };
    }
    return fragments;
  }

  function bytesFromFragments(fragments) {
    const bytes = new Uint8Array(fragments.length);
    for (let i = 0; i < fragments.length; i++) bytes[i] = fragments[i].byte;
    return bytes;
  }

  function fnv1aHex(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  const REPLAY_MODES = {
    byte: { key: 'byte', label: '单字节', size: 1, hint: '每个短动作承载 1 个字节' },
    septet: { key: 'septet', label: '每7字节', size: 7, hint: '每批 7 个字节，末批不足 7' },
    segment: { key: 'segment', label: '整段', size: 'all', hint: '整段 5000 字节一次重演' }
  };

  /** 把 total 字节按模式切成分片计划：{index,start,count} */
  function buildChunkPlan(total, modeKey) {
    const mode = REPLAY_MODES[modeKey] || REPLAY_MODES.byte;
    if (mode.size === 'all' || mode.size >= total) {
      return [{ index: 0, start: 0, count: total }];
    }
    const size = mode.size;
    const plan = [];
    for (let start = 0; start < total; start += size) {
      plan.push({ index: plan.length, start: start, count: Math.min(size, total - start) });
    }
    return plan;
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /**
   * 短动作队列：入队即受理，微任务泵排空，回调异常不影响队列。
   * 面向“双核每秒受理 800 个短动作、积压清空不超过半秒”的预算设计。
   */
  class ActionQueue {
    constructor() {
      this.tasks = [];
      this.processed = 0;
      this.totalEnqueued = 0;
      this.peakPending = 0;
      this._scheduled = false;
      this._waiters = [];
      this.onError = null;
    }

    enqueue(fn) {
      this.tasks.push(fn);
      this.totalEnqueued++;
      if (this.tasks.length > this.peakPending) this.peakPending = this.tasks.length;
      this._schedule();
      return this;
    }

    _schedule() {
      if (this._scheduled) return;
      this._scheduled = true;
      const kick = typeof queueMicrotask === 'function'
        ? queueMicrotask
        : function (f) { Promise.resolve().then(f); };
      kick(() => {
        this._scheduled = false;
        this._pump();
      });
    }

    _pump() {
      while (this.tasks.length) {
        const fn = this.tasks.shift();
        this.processed++;
        try {
          fn();
        } catch (err) {
          if (this.onError) {
            try { this.onError(err); } catch (_) { /* noop */ }
          } else if (typeof console !== 'undefined') {
            console.error('[ActionQueue] action failed:', err);
          }
        }
      }
      if (this._waiters.length) {
        const waiters = this._waiters;
        this._waiters = [];
        for (const resolve of waiters) resolve();
      }
    }

    get pending() {
      return this.tasks.length;
    }

    drained() {
      if (this.tasks.length === 0) return Promise.resolve();
      return new Promise((resolve) => this._waiters.push(resolve));
    }

    /** 受理 n 个短动作并测量“入队+清空”耗时与吞吐。 */
    async benchmark(n, work) {
      n = n || 800;
      const t0 = nowMs();
      let sink = 0;
      for (let i = 0; i < n; i++) {
        const idx = i;
        this.enqueue(function () {
          if (work) work(idx);
          else sink = (sink + Math.imul(idx + 1, 2654435761)) | 0;
        });
      }
      const enqueueMs = nowMs() - t0;
      await this.drained();
      const totalMs = nowMs() - t0;
      return {
        n: n,
        enqueueMs: enqueueMs,
        totalMs: totalMs,
        ratePerSecond: totalMs > 0 ? Math.round(n / (totalMs / 1000)) : n * 1000,
        sink: sink
      };
    }
  }

  class Emitter {
    constructor() { this._handlers = new Map(); }
    on(type, fn) {
      if (!this._handlers.has(type)) this._handlers.set(type, new Set());
      this._handlers.get(type).add(fn);
      return () => this.off(type, fn);
    }
    off(type, fn) {
      const set = this._handlers.get(type);
      if (set) set.delete(fn);
    }
    emit(type, payload) {
      const set = this._handlers.get(type);
      if (set) {
        for (const fn of Array.from(set)) {
          try { fn(payload); } catch (err) { /* 监听器异常不影响引擎 */ }
        }
      }
      const all = this._handlers.get('*');
      if (all) {
        for (const fn of Array.from(all)) {
          try { fn(type, payload); } catch (err) { /* noop */ }
        }
      }
    }
  }

  const ACTIVE_STATUSES = ['receiving', 'paused', 'stalled', 'complete'];
  const TERMINAL_STATUSES = ['confirmed', 'cancelled'];

  class BoardEngine {
    constructor(options) {
      options = options || {};
      this.bus = new Emitter();
      this.queue = options.queue || new ActionQueue();
      this.pace = Object.assign({ tickMs: 16, batchesPerTick: null, targetTicks: 80 }, options.pace || {});
      this._initState();
      this._loadSources();
    }

    on(type, fn) { return this.bus.on(type, fn); }

    _initState() {
      this.objects = new Map();       // id -> 板上物件（源件与副本）
      this.layerOrder = [];           // 图层顺序，底 -> 顶；物件号 = 下标 + 1
      this.selectedId = null;
      this.sourceDefs = [];
      this.rounds = new Map();        // roundId -> round
      this.roundOrder = [];
      this.activeRoundId = null;
      this.roundSeq = 0;
      this.copyObjSeq = 0;
      this.logEntries = [];
      this.logSeq = 0;
      this.perf = { lastBenchmark: null };
      this.draft = { sourceId: null, copyName: '', mode: 'byte' };
      this._tickTimer = null;
      this._stallTimer = null;
      this._netState = 'ok';          // ok | stall
    }

    reset() {
      this._clearTimers();
      this._initState();
      this._loadSources();
      this._changed();
      return this.getState();
    }

    _loadSources() {
      const defs = [
        {
          id: 'src-sample',
          name: '交错片段样例',
          subtitle: '5000 交错片段 · 3 通道',
          count: SAMPLE_FRAGMENT_COUNT,
          seed: 20261209,
          laneCount: 3,
          x: 16, y: 24, w: 204, h: 120,
          accent: '#6366f1',
          primary: true
        },
        {
          id: 'src-orbit',
          name: '星轨源件',
          subtitle: '256 交错片段 · 2 通道',
          count: 256,
          seed: 771024,
          laneCount: 2,
          x: 236, y: 24, w: 204, h: 120,
          accent: '#0d9488'
        },
        {
          id: 'src-tide',
          name: '潮汐源件',
          subtitle: '160 交错片段 · 2 通道',
          count: 160,
          seed: 424209,
          laneCount: 2,
          x: 456, y: 24, w: 204, h: 120,
          accent: '#d97706'
        }
      ];
      for (const def of defs) {
        const fragments = buildFragments(def.count, def.seed, def.laneCount);
        const bytes = bytesFromFragments(fragments);
        const source = Object.assign({}, def, {
          fragments: fragments,
          bytes: bytes,
          checksum: fnv1aHex(bytes),
          kind: 'source',
          createdAt: nowMs()
        });
        this.sourceDefs.push(source);
        this.objects.set(source.id, this._objectFromSource(source));
        this.layerOrder.push(source.id);
      }
      this.draft.sourceId = this.sourceDefs[0].id;
      this.draft.copyName = this.proposeCopyName(this.draft.sourceId);
      this.selectedId = this.sourceDefs[0].id;
      this._log('board:ready', {
        sourceCount: this.sourceDefs.length,
        fragmentCount: SAMPLE_FRAGMENT_COUNT,
        checksum: this.sourceDefs[0].checksum
      });
    }

    _objectFromSource(s) {
      return {
        id: s.id,
        kind: 'source',
        name: s.name,
        subtitle: s.subtitle,
        sourceId: s.id,
        roundId: null,
        x: s.x, y: s.y, w: s.w, h: s.h,
        count: s.count,
        laneCount: s.laneCount,
        checksum: s.checksum,
        accent: s.accent,
        verified: true,
        createdAt: s.createdAt
      };
    }

    // ---------------- 事件日志 ----------------

    _log(type, data) {
      let clock = '';
      try { clock = new Date().toLocaleTimeString('zh-CN', { hour12: false }); } catch (_) { clock = ''; }
      const entry = Object.assign({ seq: ++this.logSeq, type: type, at: nowMs(), clock: clock }, data || {});
      this.logEntries.push(entry);
      if (this.logEntries.length > 240) this.logEntries.splice(0, this.logEntries.length - 240);
      this.bus.emit('log', entry);
      return entry;
    }

    _changed() {
      this.bus.emit('change');
    }

    // ---------------- 查询 / 快照 ----------------

    getSource(id) {
      return this.sourceDefs.find((s) => s.id === id) || null;
    }

    getObject(id) {
      return this.objects.get(id) || null;
    }

    objectNo(id) {
      const idx = this.layerOrder.indexOf(id);
      return idx < 0 ? null : idx + 1;
    }

    proposeCopyName(sourceId) {
      const s = this.getSource(sourceId);
      if (!s) return '';
      const confirmedCopies = this.layerOrder.reduce((n, id) => {
        const o = this.objects.get(id);
        return n + (o && o.kind === 'copy' && o.sourceId === sourceId ? 1 : 0);
      }, 0);
      return s.name + '·副本' + String(confirmedCopies + 1).padStart(2, '0');
    }

    draftPreviewPosition() {
      return this._previewPosition(this.draft.sourceId);
    }

    /**
     * 副本落点网格：源件行下方的 3 列槽位，按已入板副本数顺次取槽，
     * 保证新的意图预览与已确认副本互不遮挡、可独立抓取拖动。
     */
    _previewPosition(sourceId) {
      let copyCount = 0;
      for (const id of this.layerOrder) {
        const o = this.objects.get(id);
        if (o && o.kind === 'copy') copyCount++;
      }
      const slot = copyCount % 9;
      const col = slot % 3;
      const row = Math.floor(slot / 3);
      return {
        x: 20 + col * 248,
        y: 172 + row * 178,
        w: 228,
        h: 156
      };
    }

    snapshotObject(o) {
      if (!o) return null;
      return {
        id: o.id,
        kind: o.kind,
        name: o.name,
        subtitle: o.subtitle || '',
        sourceId: o.sourceId || null,
        roundId: o.roundId || null,
        objNo: this.objectNo(o.id),
        x: Math.round(o.x), y: Math.round(o.y), w: o.w, h: o.h,
        count: o.count || 0,
        laneCount: o.laneCount || 0,
        checksum: o.checksum || '',
        accent: o.accent || '#6366f1',
        verified: !!o.verified,
        createdAt: o.createdAt || 0
      };
    }

    snapshotRound(r) {
      if (!r) return null;
      return {
        id: r.id,
        seq: r.seq,
        sourceId: r.sourceId,
        sourceName: (this.getSource(r.sourceId) || {}).name || '',
        copyName: r.copyName,
        mode: r.mode,
        modeLabel: (REPLAY_MODES[r.mode] || {}).label || r.mode,
        status: r.status,
        totalBytes: r.totalBytes,
        receivedBytes: r.receivedBytes,
        progress: r.totalBytes ? r.receivedBytes / r.totalBytes : 0,
        totalBatches: r.plan.length,
        appliedBatches: r.appliedBatches,
        chunkSizes: r.chunkSizes.slice(),
        checksum: r.checksum,
        sourceChecksum: r.sourceChecksum,
        verified: r.verified,
        copyObjId: r.copyObjId,
        preview: Object.assign({}, r.preview),
        interrupts: r.interrupts.map((it) => Object.assign({}, it)),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        completedAt: r.completedAt || null,
        confirmedAt: r.confirmedAt || null,
        cancelledAt: r.cancelledAt || null,
        cancelReason: r.cancelReason || null,
        stallDurationMs: r.stallDurationMs || 0
      };
    }

    getState() {
      return {
        version: VERSION,
        now: nowMs(),
        sample: {
          fragmentCount: SAMPLE_FRAGMENT_COUNT,
          byteCount: SAMPLE_FRAGMENT_COUNT,
          laneCount: 3,
          seed: 20261209,
          modes: Object.keys(REPLAY_MODES).map((k) => ({
            key: k, label: REPLAY_MODES[k].label, size: REPLAY_MODES[k].size, hint: REPLAY_MODES[k].hint
          })),
          canonicalChecksum: fnv1aHex(this.sourceDefs[0] ? this.sourceDefs[0].bytes : new Uint8Array(0))
        },
        sources: this.sourceDefs.map((s) => this.snapshotObject(this.objects.get(s.id))),
        objects: this.layerOrder.map((id) => this.snapshotObject(this.objects.get(id))),
        layerOrder: this.layerOrder.slice(),
        selectedId: this.selectedId,
        draft: Object.assign({}, this.draft),
        draftPreview: this.draftPreviewPosition(),
        activeRound: this.activeRoundId ? this.snapshotRound(this.rounds.get(this.activeRoundId)) : null,
        rounds: this.roundOrder.map((id) => this.snapshotRound(this.rounds.get(id))),
        log: this.logEntries.slice(-120),
        queue: { pending: this.queue.pending, processed: this.queue.processed, totalEnqueued: this.queue.totalEnqueued, peakPending: this.queue.peakPending },
        netState: this._netState,
        pace: Object.assign({}, this.pace),
        perf: this.perf
      };
    }

    // ---------------- 意图 / 选择 ----------------

    selectObject(id) {
      if (!this.objects.has(id)) return null;
      this.selectedId = id;
      this._changed();
      return this.snapshotObject(this.objects.get(id));
    }

    selectSource(sourceId) {
      const s = this.getSource(sourceId);
      if (!s) return null;
      this.draft.sourceId = sourceId;
      this.draft.copyName = this.proposeCopyName(sourceId);
      this.selectedId = sourceId;
      this._changed();
      return this.getState().draft;
    }

    setCopyName(name) {
      this.draft.copyName = String(name == null ? '' : name).slice(0, 60);
      this._changed();
      return this.draft.copyName;
    }

    setMode(modeKey) {
      if (!REPLAY_MODES[modeKey]) return false;
      if (this.activeRoundId && ACTIVE_STATUSES.indexOf(this.rounds.get(this.activeRoundId).status) >= 0) {
        return false; // 本轮进行中不允许改重演粒度
      }
      this.draft.mode = modeKey;
      this._changed();
      return true;
    }

    moveObject(id, x, y) {
      const o = this.objects.get(id);
      if (!o) return null;
      o.x = x; o.y = y;
      this._changed();
      return this.snapshotObject(o);
    }

    moveLayer(id, action) {
      const i = this.layerOrder.indexOf(id);
      if (i < 0) return null;
      let j = i;
      if (action === 'up') j = Math.min(this.layerOrder.length - 1, i + 1);       // 视觉上向上 = 更顶层
      else if (action === 'down') j = Math.max(0, i - 1);
      else if (action === 'top') j = this.layerOrder.length - 1;
      else if (action === 'bottom') j = 0;
      else if (action === 'set' && arguments[2] != null) j = Math.max(0, Math.min(this.layerOrder.length - 1, arguments[2]));
      if (j !== i) {
        this.layerOrder.splice(i, 1);
        this.layerOrder.splice(j, 0, id);
        this._log('layer:reorder', { objId: id, objNo: this.objectNo(id), action: action });
      }
      this._changed();
      return this.getState().layerOrder.slice();
    }

    // ---------------- 本轮生命周期 ----------------

    _clearTimers() {
      if (this._tickTimer) { clearTimeout(this._tickTimer); this._tickTimer = null; }
      if (this._stallTimer) { clearTimeout(this._stallTimer); this._stallTimer = null; }
    }

    startRound(options) {
      options = options || {};
      // 同一轮已存在（含收齐待确认）：重复发起返回同一轮，绝不新建。
      if (this.activeRoundId) {
        const existing = this.rounds.get(this.activeRoundId);
        if (existing && ACTIVE_STATUSES.indexOf(existing.status) >= 0) {
          return this.snapshotRound(existing);
        }
        this.activeRoundId = null;
      }
      const sourceId = options.sourceId || this.draft.sourceId;
      const source = this.getSource(sourceId);
      if (!source) throw new Error('未知源件: ' + sourceId);
      const mode = REPLAY_MODES[options.mode] ? options.mode : this.draft.mode;
      const copyName = (options.copyName != null && String(options.copyName).trim())
        ? String(options.copyName).trim()
        : (this.draft.copyName && this.draft.copyName.trim() ? this.draft.copyName.trim() : this.proposeCopyName(sourceId));

      const plan = buildChunkPlan(source.count, mode);
      const preview = this._previewPosition(source.id);
      const r = {
        id: 'round-' + (++this.roundSeq),
        seq: this.roundSeq,
        sourceId: source.id,
        copyName: copyName,
        mode: mode,
        status: 'receiving',
        plan: plan,
        chunkSizes: plan.map((b) => b.count),
        totalBytes: source.count,
        receivedBytes: 0,
        appliedBatches: 0,
        cursor: 0,
        accumulator: new Uint8Array(source.count),
        checksum: null,
        sourceChecksum: source.checksum,
        verified: false,
        copyObjId: null,
        preview: preview,
        interrupts: [],
        createdAt: nowMs(),
        updatedAt: nowMs(),
        completedAt: null,
        confirmedAt: null,
        cancelledAt: null,
        cancelReason: null,
        stallDurationMs: 0
      };
      this.rounds.set(r.id, r);
      this.roundOrder.push(r.id);
      this.activeRoundId = r.id;
      this.draft.sourceId = source.id;
      this.draft.mode = mode;
      this._netState = 'ok';
      this._log('round:start', {
        roundId: r.id, sourceId: source.id, copyName: copyName, mode: mode,
        totalBytes: r.totalBytes, batches: plan.length, chunkSizes: r.chunkSizes
      });
      this.bus.emit('round:start', this.snapshotRound(r));
      this._startPump(r);
      this._changed();
      return this.snapshotRound(r);
    }

    _startPump(r) {
      if (this._tickTimer) { clearTimeout(this._tickTimer); this._tickTimer = null; }
      const self = this;
      const tick = function () {
        self._tickTimer = null;
        const cur = self.rounds.get(r.id);
        if (!cur || cur.status !== 'receiving') return;
        self._pumpTick(cur);
        const again = self.rounds.get(r.id);
        if (again && again.status === 'receiving' && again.appliedBatches < again.plan.length) {
          self._tickTimer = setTimeout(tick, self.pace.tickMs);
          if (self._tickTimer.unref) self._tickTimer.unref();
        }
      };
      this._tickTimer = setTimeout(tick, this.pace.tickMs);
      if (this._tickTimer.unref) this._tickTimer.unref();
    }

    _pumpTick(r) {
      const totalBatches = r.plan.length;
      const autoBudget = Math.max(1, Math.ceil(totalBatches / this.pace.targetTicks));
      const budget = this.pace.batchesPerTick || autoBudget;
      let n = 0;
      while (n < budget && r.appliedBatches < totalBatches && r.status === 'receiving') {
        const batch = r.plan[r.appliedBatches];
        r.appliedBatches++;
        const roundId = r.id;
        this.queue.enqueue(() => this._applyBatch(roundId, batch));
        n++;
      }
    }

    _applyBatch(roundId, batch) {
      const r = this.rounds.get(roundId);
      if (!r || r.status !== 'receiving') return;
      const source = this.getSource(r.sourceId);
      if (!source) return;
      r.accumulator.set(source.bytes.subarray(batch.start, batch.start + batch.count), batch.start);
      r.cursor += batch.count;
      r.receivedBytes = r.cursor;
      r.updatedAt = nowMs();
      this.bus.emit('batch', { roundId: roundId, batch: { index: batch.index, start: batch.start, count: batch.count }, received: r.receivedBytes });
      if (r.cursor >= r.totalBytes) this._completeRound(r);
    }

    _completeRound(r) {
      r.status = 'complete';
      r.completedAt = nowMs();
      r.checksum = fnv1aHex(r.accumulator);
      r.verified = r.checksum === r.sourceChecksum;
      this._clearTimers();
      this._log('round:complete', {
        roundId: r.id, copyName: r.copyName, received: r.receivedBytes,
        batches: r.plan.length, checksum: r.checksum, verified: r.verified
      });
      this.bus.emit('round:complete', this.snapshotRound(r));
      this._changed();
    }

    /** 暂停（用户主动）：保留进度，可对同一轮续收。 */
    pauseRound(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (r.status === 'receiving' || r.status === 'stalled') {
        r.status = 'paused';
        r.updatedAt = nowMs();
        r.interrupts.push({
          kind: 'user-pause', at: nowMs(),
          note: '用户暂停接收，进度已保留，可续收同一轮'
        });
        this._clearTimers();
        this._log('round:pause', { roundId: r.id, received: r.receivedBytes, status: 'paused' });
        this.bus.emit('round:pause', this.snapshotRound(r));
        this._changed();
      }
      return this.snapshotRound(r);
    }

    /**
     * 续收同一轮。幂等：
     * - paused -> receiving 并恢复泵；
     * - receiving / stalled / 终态 -> 无副作用，重复调用不会新建轮次或副本。
     */
    resumeRound(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (r.status === 'paused') {
        r.status = 'receiving';
        r.updatedAt = nowMs();
        // 若暂停发生在网络暂歇期间，用户续收即视为通道恢复，闭合暂歇记录。
        const last = r.interrupts[r.interrupts.length - 1];
        const pendingStall = r.interrupts.find((it) => it.kind === 'network-stall' && !it.resolvedAt);
        if (pendingStall) pendingStall.resolvedAt = nowMs();
        if (this._netState === 'stall') {
          this._netState = 'ok';
          this._log('network:resume', { roundId: r.id, received: r.receivedBytes, code: 'NETWORK_RESUME', via: 'user-resume' });
        }
        this._log('round:resume', { roundId: r.id, received: r.receivedBytes, note: '续收同一轮' });
        this.bus.emit('round:resume', this.snapshotRound(r));
        this._startPump(r);
        this._changed();
      }
      return this.snapshotRound(r);
    }

    /** 注入一次可恢复的网络暂歇（与用户明确取消严格区分）。 */
    simulateStall(roundId, options) {
      options = options || {};
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (r.status !== 'receiving') return this.snapshotRound(r);
      const durationMs = options.durationMs == null ? 1200 : options.durationMs;
      r.status = 'stalled';
      r.stallDurationMs = durationMs;
      r.updatedAt = nowMs();
      r.interrupts.push({
        kind: 'network-stall', at: nowMs(), durationMs: durationMs,
        note: '网络暂歇：传输通道中断，已收到的片段保留，通道恢复后续传'
      });
      this._clearTimers();
      this._netState = 'stall';
      this._log('network:stall', {
        roundId: r.id, durationMs: durationMs, received: r.receivedBytes,
        code: 'NETWORK_STALL', recoverable: true
      });
      this.bus.emit('network:stall', this.snapshotRound(r));
      if (options.autoResume !== false) {
        const self = this;
        this._stallTimer = setTimeout(function () { self.resolveStall(r.id); }, durationMs);
        if (this._stallTimer.unref) this._stallTimer.unref();
      }
      this._changed();
      return this.snapshotRound(r);
    }

    /** 网络恢复：stalled -> receiving，继续同一轮。 */
    resolveStall(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (r.status !== 'stalled') return this.snapshotRound(r);
      if (this._stallTimer) { clearTimeout(this._stallTimer); this._stallTimer = null; }
      r.status = 'receiving';
      r.updatedAt = nowMs();
      const last = r.interrupts[r.interrupts.length - 1];
      if (last && last.kind === 'network-stall') last.resolvedAt = nowMs();
      this._netState = 'ok';
      this._log('network:resume', { roundId: r.id, received: r.receivedBytes, code: 'NETWORK_RESUME' });
      this.bus.emit('network:resume', this.snapshotRound(r));
      this._startPump(r);
      this._changed();
      return this.snapshotRound(r);
    }

    /** 明确放弃本轮（终态，不可续收、不会产生副本）。 */
    cancelRound(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (TERMINAL_STATUSES.indexOf(r.status) >= 0) return this.snapshotRound(r);
      r.status = 'cancelled';
      r.cancelledAt = nowMs();
      r.cancelReason = 'user-explicit-abort';
      r.updatedAt = nowMs();
      r.interrupts.push({
        kind: 'user-cancel', at: nowMs(),
        note: '用户明确放弃本轮：轮次终止，不生成副本，源件不受影响'
      });
      this._clearTimers();
      this._log('round:cancel', {
        roundId: r.id, reason: 'user-explicit-abort', code: 'USER_CANCEL',
        received: r.receivedBytes, copyName: r.copyName
      });
      this.bus.emit('round:cancel', this.snapshotRound(r));
      if (this.activeRoundId === r.id) this.activeRoundId = null;
      this.draft.copyName = this.proposeCopyName(this.draft.sourceId);
      this._changed();
      return this.snapshotRound(r);
    }

    /**
     * 收齐确认：把本轮预览落为一个可独立移动的副本，加入图层顶端。
     * 幂等：同一轮重复确认只返回既有副本，不会再多一件。
     */
    confirmRound(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      if (r.status === 'confirmed' && r.copyObjId) {
        return { round: this.snapshotRound(r), object: this.snapshotObject(this.objects.get(r.copyObjId)), duplicated: true };
      }
      if (r.status !== 'complete') {
        const err = new Error('本轮尚未收齐，不能确认（status=' + r.status + '）');
        err.code = 'ROUND_NOT_COMPLETE';
        throw err;
      }
      const obj = {
        id: 'copy-' + (++this.copyObjSeq),
        kind: 'copy',
        name: r.copyName,
        subtitle: (REPLAY_MODES[r.mode] || { label: r.mode }).label + ' · ' + r.totalBytes + ' 片段 · 校验' + (r.verified ? '一致' : '异常'),
        sourceId: r.sourceId,
        roundId: r.id,
        x: r.preview.x, y: r.preview.y, w: r.preview.w, h: r.preview.h,
        count: r.totalBytes,
        laneCount: (this.getSource(r.sourceId) || {}).laneCount || 0,
        checksum: r.checksum,
        accent: '#7c3aed',
        verified: r.verified,
        createdAt: nowMs()
      };
      this.objects.set(obj.id, obj);
      this.layerOrder.push(obj.id); // 新副本在图层最顶，物件号与图层顺序一致
      r.copyObjId = obj.id;
      r.status = 'confirmed';
      r.confirmedAt = nowMs();
      r.updatedAt = nowMs();
      this.activeRoundId = null;
      this.selectedId = obj.id;
      this._log('round:confirm', {
        roundId: r.id, objId: obj.id, objNo: this.objectNo(obj.id),
        name: obj.name, checksum: obj.checksum
      });
      this.bus.emit('round:confirm', { round: this.snapshotRound(r), object: this.snapshotObject(obj) });
      this.bus.emit('object:added', this.snapshotObject(obj));
      this.draft.copyName = this.proposeCopyName(this.draft.sourceId);
      this._changed();
      return { round: this.snapshotRound(r), object: this.snapshotObject(obj), duplicated: false };
    }

    /** 测试/演示用：不经过定时器，把剩余分片一次性排入队列并等其排空。 */
    async fastForward(roundId) {
      const r = this._resolveRound(roundId);
      if (!r) return null;
      this._clearTimers();
      if (r.status === 'paused') r.status = 'receiving';
      if (r.status !== 'receiving') {
        this._changed();
        return this.snapshotRound(r);
      }
      const startIdx = r.appliedBatches;
      for (let i = startIdx; i < r.plan.length; i++) {
        const batch = r.plan[i];
        r.appliedBatches++;
        this.queue.enqueue(() => this._applyBatch(r.id, batch));
      }
      await this.queue.drained();
      this._changed();
      return this.snapshotRound(r);
    }

    waitForRound(roundId, statuses, timeoutMs) {
      const want = new Set(Array.isArray(statuses) ? statuses : [statuses]);
      const r0 = this.rounds.get(roundId);
      if (r0 && want.has(r0.status)) return Promise.resolve(this.snapshotRound(r0));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          off();
          reject(new Error('waitForRound 超时: ' + roundId + ' 未进入 ' + Array.from(want).join('/')));
        }, timeoutMs || 15000);
        if (timer.unref) timer.unref();
        const off = this.bus.on('change', () => {
          const r = this.rounds.get(roundId);
          if (r && want.has(r.status)) {
            clearTimeout(timer);
            off();
            resolve(this.snapshotRound(r));
          }
        });
      });
    }

    _resolveRound(roundId) {
      if (roundId) return this.rounds.get(roundId) || null;
      return this.activeRoundId ? this.rounds.get(this.activeRoundId) : null;
    }

    async benchmarkActions(n) {
      const result = await this.queue.benchmark(n || 800);
      const report = {
        n: result.n,
        drainMs: Number(result.totalMs.toFixed(3)),
        enqueueMs: Number(result.enqueueMs.toFixed(3)),
        ratePerSecond: result.ratePerSecond,
        requiredRate: 800,
        drainLimitMs: 500,
        ok: result.totalMs <= 500 && result.ratePerSecond >= 800
      };
      this.perf.lastBenchmark = report;
      this._log('perf:benchmark', report);
      this._changed();
      return report;
    }
  }

  return {
    VERSION: VERSION,
    SAMPLE_FRAGMENT_COUNT: SAMPLE_FRAGMENT_COUNT,
    LANES: LANES,
    REPLAY_MODES: REPLAY_MODES,
    buildFragments: buildFragments,
    bytesFromFragments: bytesFromFragments,
    fnv1aHex: fnv1aHex,
    buildChunkPlan: buildChunkPlan,
    ActionQueue: ActionQueue,
    BoardEngine: BoardEngine,
    sleep: sleep
  };
});
