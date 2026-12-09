/*!
 * 教学讲义分发核心（无 DOM 依赖，浏览器经典脚本与 Node CommonJS 通用）
 * 负责：已签准示范图讲义打包、三组各 30 份领取、断线待补与联网只补缺份、
 *       只按可打开原图的讲义计实发，以及任意字节位置分包下与整串解析一致的消息流。
 */
(function (root, factory) {
  const Teaching = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Teaching;
  } else {
    root.TeachingCore = Teaching;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const VERSION = '1.0.0';
  const GROUPS = ['G1', 'G2', 'G3'];
  const GROUP_LABELS = { G1: '一组', G2: '二组', G3: '三组' };
  const COPIES_PER_GROUP = 30;
  const FIELD_SEP = 0x7c;   // '|'
  const LINE_FEED = 0x0a;   // '\n'
  const BACKSLASH = 0x5c;   // '\\'
  const CARRIAGE_RETURN = 0x0d;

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

  // ---------------- 线路协议：转义 / 还原 ----------------
  // 字段分隔 '|'、帧分隔 '\n'、反斜杠本身均需转义；'\r' 一并转义，避免原始图名里的换行破坏帧边界。

  function escapeField(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\p')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');
  }

  function unescapeField(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\') {
        const nx = text[i + 1];
        if (nx === '\\') { out += '\\'; i++; }
        else if (nx === 'p') { out += '|'; i++; }
        else if (nx === 'n') { out += '\n'; i++; }
        else if (nx === 'r') { out += '\r'; i++; }
        else out += ch; // 未识别转义保留原样
      } else {
        out += ch;
      }
    }
    return out;
  }

  /** 编码一条记录为不含换行的帧文本（字段已转义）。 */
  function encodeFrame(record) {
    if (record.type === 'approve') {
      return ['approve', record.imageId, escapeField(record.imageName), record.checksum,
        record.readable ? '1' : '0'].join('|');
    }
    if (record.type === 'copy') {
      return ['copy', record.imageId, escapeField(record.imageName), record.targetGroup,
        String(record.copies), escapeField(record.reason || '')].join('|');
    }
    if (record.type === 'receipt') {
      return ['receipt', record.groupId, record.imageId, String(record.copyIndex),
        String(record.seq), record.openable ? '1' : '0'].join('|');
    }
    throw new Error('未知记录类型: ' + record.type);
  }

  /** 把记录数组编码为整串字节（含尾换行），作为“一次性整串解析”的对照基准。 */
  function encodeStream(records) {
    const text = records.map(encodeFrame).join('\n') + '\n';
    return new TextEncoder().encode(text);
  }

  function parseFrame(frameText) {
    const rawFields = frameText.split('|');
    const fields = rawFields.map(unescapeField);
    const type = fields[0];
    if (type === 'approve' && fields.length === 5) {
      if (fields[4] !== '0' && fields[4] !== '1') return { type: 'malformed', raw: frameText };
      return {
        type: 'approve',
        imageId: fields[1],
        imageName: fields[2],
        checksum: fields[3],
        readable: fields[4] === '1'
      };
    }
    if (type === 'copy' && fields.length === 6) {
      const copies = Number(fields[4]);
      if (!Number.isInteger(copies) || copies < 0) return { type: 'malformed', raw: frameText };
      return {
        type: 'copy',
        imageId: fields[1],
        imageName: fields[2],
        targetGroup: fields[3],
        copies: copies,
        reason: fields[5]
      };
    }
    if (type === 'receipt' && fields.length === 6) {
      const copyIndex = Number(fields[3]);
      const seq = Number(fields[4]);
      if (!Number.isInteger(copyIndex) || copyIndex < 0 || !Number.isInteger(seq) || seq < 0) {
        return { type: 'malformed', raw: frameText };
      }
      return {
        type: 'receipt',
        groupId: fields[1],
        imageId: fields[2],
        copyIndex: copyIndex,
        seq: seq,
        openable: fields[5] === '1'
      };
    }
    return { type: 'malformed', raw: frameText };
  }

  /**
   * 字节流帧解析器：按字节在 '\n' 处切帧，UTF-8 多字节序列跨包时缓存尾部，
   * 任意字节位置分包都与整串一次性喂入结果一致。
   */
  class StreamParser {
    constructor() {
      this._chunks = [];
      this._length = 0;
      this.records = [];
      this.errors = [];
      this.onRecord = null;
      this.onError = null;
    }

    push(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === LINE_FEED) {
          this._append(bytes.subarray(start, i));
          this._emitFrame();
          start = i + 1;
        }
      }
      if (start < bytes.length) this._append(bytes.subarray(start));
      return this.records;
    }

    _append(part) {
      this._chunks.push(part);
      this._length += part.length;
    }

    _emitFrame() {
      let frameBytes;
      if (this._chunks.length === 1) {
        frameBytes = this._chunks[0];
      } else {
        frameBytes = new Uint8Array(this._length);
        let off = 0;
        for (const c of this._chunks) { frameBytes.set(c, off); off += c.length; }
      }
      this._chunks = [];
      this._length = 0;
      // 去掉可能的 CR；空帧忽略
      if (frameBytes.length && frameBytes[frameBytes.length - 1] === CARRIAGE_RETURN) {
        frameBytes = frameBytes.subarray(0, frameBytes.length - 1);
      }
      if (!frameBytes.length) return;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: false }).decode(frameBytes);
      } catch (err) {
        this._fail(frameBytes, err);
        return;
      }
      const record = parseFrame(text);
      if (record.type === 'malformed') {
        this._fail(frameBytes, new Error('malformed frame: ' + text));
        return;
      }
      this.records.push(record);
      if (this.onRecord) {
        try { this.onRecord(record); } catch (_) { /* 监听器异常不影响解析 */ }
      }
    }

    _fail(frameBytes, err) {
      const entry = { at: nowMs(), error: err, frameBytes: frameBytes };
      this.errors.push(entry);
      if (this.onError) {
        try { this.onError(entry); } catch (_) { /* noop */ }
      }
    }

    /** 仍有未成帧的残留字节（对端未发换行）。 */
    get pendingBytes() { return this._length; }

    flush() {
      if (this._length > 0) {
        this._fail(this._takeAll(), new Error('stream ended without line-feed'));
      }
      return this.records;
    }

    _takeAll() {
      const all = new Uint8Array(this._length);
      let off = 0;
      for (const c of this._chunks) { all.set(c, off); off += c.length; }
      this._chunks = [];
      this._length = 0;
      return all;
    }
  }

  /** 整串一次性解析的便捷封装，作为分包解析的对照基准。 */
  function parseAll(bytes) {
    const parser = new StreamParser();
    parser.push(bytes);
    parser.flush();
    return parser;
  }

  // ---------------- 已签准示范图（讲义母版） ----------------

  /**
   * 构造已签准示范图清单。readable 由确定种子推导，保证可复现；
   * 图名刻意包含转义敏感字符（反斜杠、竖线、换行），用于压协议转义。
   */
  function buildApprovedImages() {
    const defs = [
      { id: 'img-aurora', name: '极光示范图\\A-01|主图', checksum: 'a1b2c3d4' },
      { id: 'img-tide', name: '潮汐示范图/B-02（备）', checksum: 'b2c3d4e5' },
      { id: 'img-orbit', name: '星轨示范图\nC-03|终签', checksum: 'c3d4e5f6' },
      { id: 'img-coral', name: '珊瑚示范图\\D|04\n副版', checksum: 'd4e5f607' }
    ];
    // 第一张与第三张原图可打开；第二、第四张打不开（不计实发，只留待补）
    const readableIds = new Set(['img-aurora', 'img-orbit']);
    return defs.map((d) => ({
      imageId: d.id,
      imageName: d.name,
      checksum: d.checksum,
      readable: readableIds.has(d.id)
    }));
  }

  // ---------------- 讲义分发引擎 ----------------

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
          try { fn(payload); } catch (_) { /* 监听器异常不影响引擎 */ }
        }
      }
    }
  }

  /**
   * 教学讲义分发：
   * - approve 建立已签准母版（含原图是否可打开）；
   * - copy 给指定组打包 N 份（默认 30），生成组内 copyIndex 槽位与待补记录；
   * - receipt 为组内某一份的领取回执，幂等；只有原图可打开才确认并计入实发；
   * - 断线期间的缺份只挂该组待补，reconnect 后重发回执只补齐缺的那几份。
   */
  class HandoutEngine {
    constructor(options) {
      options = options || {};
      this.bus = new Emitter();
      this.groups = (options.groups || GROUPS).slice();
      this.copiesPerGroup = options.copiesPerGroup || COPIES_PER_GROUP;
      this.images = new Map();        // imageId -> 母版
      this.imageOrder = [];
      this.groupState = new Map();    // groupId -> state
      for (const g of this.groups) this.groupState.set(g, this._blankGroup(g));
      this.confirmed = [];            // 已确认领取序列（全局 seq 升序）
      this.receiptSeq = 0;
      this.logEntries = [];
      this.logSeq = 0;
      this.offlineGroups = new Set();
      this.perf = { lastBenchmark: null };
    }

    on(type, fn) { return this.bus.on(type, fn); }

    _blankGroup(groupId) {
      return {
        groupId: groupId,
        label: GROUP_LABELS[groupId] || groupId,
        online: true,
        // imageId -> { imageId, copies, items: Map(copyIndex -> item), pending: Map(key -> pendingEntry) }
        handouts: new Map(),
        deliveredCount: 0,  // 实打实能打开原图的实发份数
        receiptCount: 0,    // 收到的回执总数（含打不开/重复）
        reconnects: 0
      };
    }

    _log(type, data) {
      const entry = Object.assign({ seq: ++this.logSeq, type: type, at: nowMs() }, data || {});
      this.logEntries.push(entry);
      if (this.logEntries.length > 400) this.logEntries.splice(0, this.logEntries.length - 400);
      this.bus.emit('log', entry);
      return entry;
    }

    // ---- 母版签准 ----

    approve(record) {
      const existing = this.images.get(record.imageId);
      if (existing) {
        // 重复签准：以最新可读状态为准，但不重建已打包槽位
        existing.readable = !!record.readable;
        existing.checksum = record.checksum || existing.checksum;
        existing.imageName = record.imageName || existing.imageName;
        this._log('image:reapprove', { imageId: record.imageId, readable: existing.readable });
        return existing;
      }
      const image = {
        imageId: record.imageId,
        imageName: record.imageName,
        checksum: record.checksum,
        readable: !!record.readable,
        approvedAt: nowMs()
      };
      this.images.set(image.imageId, image);
      this.imageOrder.push(image.imageId);
      this._log('image:approve', { imageId: image.imageId, readable: image.readable });
      this.bus.emit('image:approve', image);
      return image;
    }

    // ---- 打包分发 ----

    copy(record) {
      const image = this.images.get(record.imageId);
      if (!image) {
        const err = new Error('母版未签准，不能打包: ' + record.imageId);
        err.code = 'IMAGE_NOT_APPROVED';
        throw err;
      }
      const group = this.groupState.get(record.targetGroup);
      if (!group) {
        const err = new Error('未知学生小组: ' + record.targetGroup);
        err.code = 'UNKNOWN_GROUP';
        throw err;
      }
      const copies = Math.max(0, Math.min(this.copiesPerGroup, Number(record.copies) || 0));
      let handout = group.handouts.get(record.imageId);
      if (handout) {
        // 同一组同一母版重复打包：幂等返回既有包，不重复建槽
        this._log('copy:dedupe', { groupId: group.groupId, imageId: record.imageId, copies: handout.copies });
        return this._snapshotHandout(group, handout);
      }
      const items = new Map();
      const pending = new Map();
      for (let i = 0; i < copies; i++) {
        items.set(i, {
          copyIndex: i,
          imageId: record.imageId,
          status: 'pending',         // pending | delivered | unreadable
          seq: null,
          openable: null,
          updatedAt: 0
        });
        // 每份先挂待补；原图打不开的份即使回执到达也不会消除
        pending.set(this._pendingKey(record.imageId, i), {
          imageId: record.imageId,
          copyIndex: i,
          reason: image.readable ? 'awaiting-receipt' : 'source-unreadable',
          since: nowMs()
        });
      }
      handout = { imageId: record.imageId, copies: copies, items: items, pending: pending };
      group.handouts.set(record.imageId, handout);
      this._log('copy:pack', {
        groupId: group.groupId, imageId: record.imageId, copies: copies,
        readable: image.readable, reason: record.reason || ''
      });
      this.bus.emit('copy:pack', { groupId: group.groupId, handout: this._snapshotHandout(group, handout) });
      return this._snapshotHandout(group, handout);
    }

    _pendingKey(imageId, copyIndex) { return imageId + '#' + copyIndex; }

    // ---- 组连接状态 ----

    markOffline(groupId) {
      const group = this.groupState.get(groupId);
      if (!group || !group.online) return this.snapshotGroup(groupId);
      group.online = false;
      this.offlineGroups.add(groupId);
      this._log('group:offline', { groupId: groupId, note: '中途断线：缺份只挂本组待补' });
      this.bus.emit('group:offline', { groupId: groupId });
      return this.snapshotGroup(groupId);
    }

    /**
     * 网络连回来：只闭合“等待回执”的待补状态记录并不重发已确认份；
     * 真正补哪几份由后续重发的 receipt 决定（缺哪补哪），已确认份幂等跳过。
     */
    reconnect(groupId) {
      const group = this.groupState.get(groupId);
      if (!group) return null;
      if (!group.online) {
        group.online = true;
        group.reconnects += 1;
        this.offlineGroups.delete(groupId);
        const missing = this._missingIndices(group);
        this._log('group:reconnect', {
          groupId: groupId, missingCount: missing.length,
          note: '联网只补齐缺的那几份，已确认份不重发'
        });
        this.bus.emit('group:reconnect', { groupId: groupId, missing: missing });
      }
      return this.snapshotGroup(groupId);
    }

    _missingIndices(group) {
      const out = [];
      for (const handout of group.handouts.values()) {
        for (const item of handout.items.values()) {
          if (item.status === 'pending') {
            out.push({ imageId: handout.imageId, copyIndex: item.copyIndex });
          }
        }
      }
      return out;
    }

    // ---- 领取回执 ----

    /**
     * 处理一条领取回执。返回 {accepted, item, reason}。
     * 幂等：同一 (组, 母版, copyIndex) 的重复回执不改变实发数与确认序列。
     */
    receipt(record) {
      const group = this.groupState.get(record.groupId);
      if (!group) {
        const err = new Error('未知学生小组: ' + record.groupId);
        err.code = 'UNKNOWN_GROUP';
        throw err;
      }
      const handout = group.handouts.get(record.imageId);
      if (!handout) {
        const err = new Error('该组未打包此母版讲义: ' + record.imageId);
        err.code = 'HANDOUT_NOT_PACKED';
        throw err;
      }
      const idx = Number(record.copyIndex);
      const item = handout.items.get(idx);
      if (!item) {
        const err = new Error('副本序号越界: ' + idx);
        err.code = 'COPY_INDEX_OUT_OF_RANGE';
        throw err;
      }
      group.receiptCount += 1;

      // 幂等：已确认（delivered）的份，重复回执直接跳过，不重复计数
      if (item.status === 'delivered') {
        this._log('receipt:dedupe', {
          groupId: group.groupId, imageId: record.imageId, copyIndex: idx, seq: record.seq
        });
        return { accepted: false, duplicated: true, item: this._snapshotItem(item), reason: 'already-delivered' };
      }

      const image = this.images.get(record.imageId);
      const sourceOpenable = !!image && image.readable && !!record.openable;
      item.openable = sourceOpenable;
      item.updatedAt = nowMs();

      if (!sourceOpenable) {
        // 原图打不开：不计入本组实发，待补保留为 source-unreadable
        item.status = 'unreadable';
        const key = this._pendingKey(record.imageId, idx);
        const p = handout.pending.get(key);
        if (p) p.reason = 'source-unreadable';
        this._log('receipt:unreadable', {
          groupId: group.groupId, imageId: record.imageId, copyIndex: idx,
          note: '打不开原图，不计实发，保留待补'
        });
        this.bus.emit('receipt:unreadable', { groupId: group.groupId, imageId: record.imageId, copyIndex: idx });
        return { accepted: false, duplicated: false, item: this._snapshotItem(item), reason: 'source-unreadable' };
      }

      // 实打实能打开原图：确认领取，计入实发并移出待补
      item.status = 'delivered';
      item.seq = ++this.receiptSeq;
      group.deliveredCount += 1;
      handout.pending.delete(this._pendingKey(record.imageId, idx));
      const confirmed = {
        seq: item.seq,
        groupId: group.groupId,
        imageId: record.imageId,
        imageName: image ? image.imageName : '',
        copyIndex: idx,
        wireSeq: record.seq,
        at: item.updatedAt
      };
      this.confirmed.push(confirmed);
      this._log('receipt:confirm', {
        seq: item.seq, groupId: group.groupId, imageId: record.imageId, copyIndex: idx
      });
      this.bus.emit('receipt:confirmed', confirmed);
      return { accepted: true, duplicated: false, item: this._snapshotItem(item), reason: 'delivered' };
    }

    /** 把解析出的记录依次喂入引擎；malformed/未知类型计入 skipped，不中断。 */
    ingest(records) {
      const result = { processed: 0, skipped: 0, errors: [] };
      for (const rec of records) {
        try {
          if (rec.type === 'approve') { this.approve(rec); result.processed++; }
          else if (rec.type === 'copy') { this.copy(rec); result.processed++; }
          else if (rec.type === 'receipt') { this.receipt(rec); result.processed++; }
          else { result.skipped++; }
        } catch (err) {
          result.skipped++;
          result.errors.push({ record: rec, error: err.message, code: err.code });
        }
      }
      return result;
    }

    /** 便捷：一段字节流经分包解析后直接喂入。 */
    ingestBytes(bytes) {
      const parser = new StreamParser();
      parser.push(bytes);
      parser.flush();
      return { ingest: this.ingest(parser.records), parseErrors: parser.errors };
    }

    // ---- 查询 / 快照 ----

    getConfirmedSequence() {
      return this.confirmed
        .slice()
        .sort((a, b) => (a.seq - b.seq) || (a.wireSeq - b.wireSeq))
        .map((c) => ({ groupId: c.groupId, imageId: c.imageId, copyIndex: c.copyIndex, seq: c.seq }));
    }

    getDeliveredCounts() {
      const out = {};
      for (const g of this.groups) out[g] = this.groupState.get(g).deliveredCount;
      return out;
    }

    _snapshotItem(item) {
      return {
        copyIndex: item.copyIndex,
        status: item.status,
        openable: item.openable,
        seq: item.seq,
        updatedAt: item.updatedAt
      };
    }

    _snapshotHandout(group, handout) {
      const image = this.images.get(handout.imageId);
      const items = Array.from(handout.items.values()).map((it) => this._snapshotItem(it));
      const pending = Array.from(handout.pending.values()).map((p) => Object.assign({}, p));
      const delivered = items.filter((i) => i.status === 'delivered').length;
      const unreadable = items.filter((i) => i.status === 'unreadable').length;
      return {
        groupId: group.groupId,
        imageId: handout.imageId,
        imageName: image ? image.imageName : '',
        sourceReadable: image ? image.readable : false,
        copies: handout.copies,
        delivered: delivered,
        unreadable: unreadable,
        awaiting: handout.copies - delivered - unreadable,
        items: items,
        pending: pending
      };
    }

    snapshotGroup(groupId) {
      const group = this.groupState.get(groupId);
      if (!group) return null;
      const handouts = Array.from(group.handouts.values()).map((h) => this._snapshotHandout(group, h));
      return {
        groupId: group.groupId,
        label: group.label,
        online: group.online,
        reconnects: group.reconnects,
        receiptCount: group.receiptCount,
        deliveredCount: group.deliveredCount,
        quota: this.copiesPerGroup,
        handouts: handouts,
        pendingCount: handouts.reduce((n, h) => n + h.pending.length, 0)
      };
    }

    getState() {
      return {
        version: VERSION,
        groups: this.groups.map((g) => this.snapshotGroup(g)),
        images: this.imageOrder.map((id) => {
          const im = this.images.get(id);
          return { imageId: im.imageId, imageName: im.imageName, checksum: im.checksum, readable: im.readable };
        }),
        confirmed: this.getConfirmedSequence(),
        deliveredCounts: this.getDeliveredCounts(),
        offlineGroups: Array.from(this.offlineGroups),
        log: this.logEntries.slice(-160),
        perf: this.perf
      };
    }

    // ---- 性能压测：200 并发回执，完整可读讲义交付延迟 ----

    /**
     * 模拟 n 份并发回执（默认 200）同批到达，经微任务泵并发受理。
     * 每份从“批次到达时刻”计时到它被泵出并确认交付，得到等待+处理的端到端延迟分布；
     * workMs 可注入每份处理耗时以模拟四核机器上的真实竞争（默认 0，纯引擎路径）。
     */
    async benchmarkConcurrency(n, workMs) {
      n = n || 200;
      workMs = workMs || 0;
      // 压测引擎单独放宽每组槽位，避免与课堂场景的 30 份/组配额耦合
      const perGroup = Math.ceil(n / this.groups.length);
      const engine = new HandoutEngine({ groups: this.groups, copiesPerGroup: perGroup });
      engine.ingest([{
        type: 'approve', imageId: 'img-bench', imageName: '压测母版',
        checksum: 'beef0001', readable: true
      }]);
      const records = [];
      let built = 0;
      for (const g of this.groups) {
        engine.copy({ type: 'copy', imageId: 'img-bench', imageName: 'img-bench', targetGroup: g, copies: perGroup, reason: '' });
        for (let i = 0; i < perGroup && built < n; i++, built++) {
          records.push({ type: 'receipt', groupId: g, imageId: 'img-bench', copyIndex: i, seq: built + 1, openable: true });
        }
      }

      const latencies = new Array(n);
      const microtask = typeof queueMicrotask === 'function'
        ? queueMicrotask
        : (fn) => Promise.resolve().then(fn);
      const batchStart = nowMs();
      let done = 0;
      let resolveDone;
      const allDone = new Promise((res) => { resolveDone = res; });

      for (let i = 0; i < n; i++) {
        const idx = i;
        microtask(() => {
          if (workMs > 0) {
            // 自旋模拟处理耗时，不把计时让给真实定时器
            const until = nowMs() + workMs;
            while (nowMs() < until) { /* busy wait */ }
          }
          engine.receipt(records[idx]);
          latencies[idx] = nowMs() - batchStart;
          done++;
          if (done === n) resolveDone();
        });
      }
      await allDone;
      const wallMs = nowMs() - batchStart;
      const sorted = latencies.slice().sort((a, b) => a - b);
      const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
      const report = {
        n: n,
        groups: this.groups.length,
        wallMs: Number(wallMs.toFixed(3)),
        p50Ms: Number(pct(50).toFixed(3)),
        p95Ms: Number(pct(95).toFixed(3)),
        p99Ms: Number(pct(99).toFixed(3)),
        maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
        deliveredCounts: engine.getDeliveredCounts(),
        confirmedLength: engine.confirmed.length,
        p95LimitMs: 160,
        ok: pct(95) <= 160
      };
      this.perf.lastBenchmark = report;
      this._log('perf:benchmark', report);
      return report;
    }
  }

  // ---------------- 场景夹具：三组各 30 份的完整消息流 ----------------

  /**
   * 构造一条教学场景消息流：
   * approve（含转义图名）→ 每组每张母版 copy 30 → 全部 receipt。
   * faultImage 指向的母版回执标记 openable=false（模拟打不开原图）。
   */
  function buildScenarioStream(options) {
    options = options || {};
    const images = options.images || buildApprovedImages();
    const groups = options.groups || GROUPS;
    const copies = options.copies || COPIES_PER_GROUP;
    const records = [];
    for (const im of images) {
      records.push({ type: 'approve', imageId: im.imageId, imageName: im.imageName, checksum: im.checksum, readable: im.readable });
    }
    let seq = 0;
    for (const im of images) {
      for (const g of groups) {
        records.push({ type: 'copy', imageId: im.imageId, imageName: im.imageName, targetGroup: g, copies: copies, reason: '课堂分发' });
        for (let i = 0; i < copies; i++) {
          seq += 1;
          records.push({
            type: 'receipt', groupId: g, imageId: im.imageId, copyIndex: i,
            seq: seq, openable: im.readable
          });
        }
      }
    }
    return records;
  }

  return {
    VERSION: VERSION,
    GROUPS: GROUPS,
    GROUP_LABELS: GROUP_LABELS,
    COPIES_PER_GROUP: COPIES_PER_GROUP,
    escapeField: escapeField,
    unescapeField: unescapeField,
    encodeFrame: encodeFrame,
    encodeStream: encodeStream,
    parseFrame: parseFrame,
    StreamParser: StreamParser,
    parseAll: parseAll,
    buildApprovedImages: buildApprovedImages,
    buildScenarioStream: buildScenarioStream,
    HandoutEngine: HandoutEngine,
    mulberry32: mulberry32
  };
});
