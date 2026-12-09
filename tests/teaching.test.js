const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../src/teaching.js');

// ---------------- 协议：转义 / 还原 / 帧编码 ----------------

test('转义图名：反斜杠、竖线、换行均可逆还原', () => {
  const names = [
    '极光示范图\\A-01|主图',
    '星轨示范图\nC-03|终签',
    '珊瑚示范图\\D|04\n副版',
    '普通名字-无特殊',
    '\\\\双反斜杠||双竖线\n\r混排'
  ];
  for (const name of names) {
    const escaped = T.escapeField(name);
    // 转义后裸分隔符不得出现（竖线与换行只能以转义对形式存在）
    assert.ok(!escaped.includes('|'), '转义后不应含裸竖线: ' + escaped);
    assert.ok(!escaped.includes('\n'), '转义后不应含裸换行');
    assert.ok(!escaped.includes('\r'), '转义后不应含裸回车');
    assert.equal(T.unescapeField(escaped), name);
  }
});

test('encodeFrame/parseFrame 对三类记录往返一致，且转义图名不破坏字段边界', () => {
  const records = [
    { type: 'approve', imageId: 'img-1', imageName: 'a\\b|c\nd', checksum: 'cafe0001', readable: true },
    { type: 'copy', imageId: 'img-1', imageName: 'a\\b|c\nd', targetGroup: 'G1', copies: 30, reason: '课堂|分发\\原因' },
    { type: 'receipt', groupId: 'G2', imageId: 'img-1', copyIndex: 7, seq: 42, openable: false }
  ];
  for (const rec of records) {
    const frame = T.encodeFrame(rec);
    assert.ok(!frame.includes('\n'), '单帧不含换行');
    const back = T.parseFrame(frame);
    assert.equal(back.type, rec.type);
    assert.deepEqual(back, rec);
  }
});

test('整串编码再解析与原记录完全相等（含转义图名、复制调用、领取回执）', () => {
  const images = T.buildApprovedImages();
  const stream = T.buildScenarioStream({ images: images });
  const bytes = T.encodeStream(stream);
  const parser = T.parseAll(bytes);
  assert.equal(parser.errors.length, 0);
  assert.equal(parser.records.length, stream.length);
  assert.deepEqual(parser.records, stream);
});

// ---------------- 字节流：任意位置分包等价 ----------------

test('单字节逐字节喂入与整串一次性解析结果分毫不差', () => {
  const images = T.buildApprovedImages();
  const bytes = T.encodeStream(T.buildScenarioStream({ images: images }));
  const whole = T.parseAll(bytes);

  const p = new T.StreamParser();
  const live = [];
  p.onRecord = (r) => live.push(r);
  for (let i = 0; i < bytes.length; i++) p.push(bytes.subarray(i, i + 1));
  p.flush();

  assert.equal(p.errors.length, 0);
  assert.equal(p.records.length, whole.records.length);
  assert.equal(live.length, whole.records.length);
  assert.deepEqual(p.records, whole.records);
  assert.deepEqual(live, whole.records);
  assert.equal(p.pendingBytes, 0);
});

test('在每一个字节位置切两包，已确认序列与实发份数都与整串解析一致', () => {
  const images = T.buildApprovedImages();
  const bytes = T.encodeStream(T.buildScenarioStream({ images: images }));
  const wholeEngine = new T.HandoutEngine();
  const wholeParsed = T.parseAll(bytes);
  wholeEngine.ingest(wholeParsed.records);
  const baseSeq = wholeEngine.getConfirmedSequence();
  const baseCounts = wholeEngine.getDeliveredCounts();

  let positions = 0;
  for (let pos = 0; pos <= bytes.length; pos++) {
    const parser = new T.StreamParser();
    parser.push(bytes.subarray(0, pos));
    parser.push(bytes.subarray(pos));
    parser.flush();
    assert.equal(parser.records.length, wholeParsed.records.length, '位置 ' + pos + ' 记录数不一致');
    assert.deepEqual(parser.records, wholeParsed.records, '位置 ' + pos + ' 记录内容不一致');

    const engine = new T.HandoutEngine();
    engine.ingest(parser.records);
    assert.deepEqual(engine.getConfirmedSequence(), baseSeq, '位置 ' + pos + ' 已确认序列不一致');
    assert.deepEqual(engine.getDeliveredCounts(), baseCounts, '位置 ' + pos + ' 实发份数不一致');
    positions++;
  }
  assert.ok(positions > 1000, '应覆盖上千个切点，实际 ' + positions);
});

test('随机大小分包（含多字节 UTF-8 跨包）结果与整串一致', () => {
  const images = T.buildApprovedImages();
  const bytes = T.encodeStream(T.buildScenarioStream({ images: images }));
  const base = T.parseAll(bytes).records;
  const rng = T.mulberry32(20261209);
  for (let trial = 0; trial < 40; trial++) {
    const parser = new T.StreamParser();
    let pos = 0;
    while (pos < bytes.length) {
      const step = 1 + Math.floor(rng() * 17);
      parser.push(bytes.subarray(pos, Math.min(bytes.length, pos + step)));
      pos += step;
    }
    parser.flush();
    assert.equal(parser.errors.length, 0);
    assert.deepEqual(parser.records, base);
  }
});

test('坏帧与缺尾换行进入 errors，不污染已解析记录', () => {
  const good = T.encodeFrame({ type: 'approve', imageId: 'i', imageName: 'n', checksum: 'k', readable: true }) + '\n';
  const bad = 'receipt|G1|i|notanumber|x|1\n';
  const trailing = 'approve|i2|n2|k2|1'; // 无尾换行
  const bytes = new TextEncoder().encode(good + bad + trailing);
  const parser = new T.StreamParser();
  parser.push(bytes);
  parser.flush();
  assert.equal(parser.records.length, 1);
  assert.equal(parser.records[0].imageId, 'i');
  assert.ok(parser.errors.length >= 2);
});

// ---------------- 引擎：打包 / 领取 / 实发口径 ----------------

test('三个组各打包 30 份，初始全部待补且实发为 0', () => {
  const e = new T.HandoutEngine();
  e.ingest(T.buildApprovedImages().map((im) => ({ type: 'approve', ...im })));
  for (const g of T.GROUPS) {
    e.copy({ type: 'copy', imageId: 'img-aurora', imageName: 'x', targetGroup: g, copies: 30, reason: '' });
  }
  const st = e.getState();
  assert.equal(st.groups.length, 3);
  for (const g of st.groups) {
    assert.equal(g.quota, 30);
    assert.equal(g.handouts[0].copies, 30);
    assert.equal(g.handouts[0].awaiting, 30);
    assert.equal(g.pendingCount, 30);
    assert.equal(g.deliveredCount, 0);
  }
});

test('完整场景：可读母版每组实发 60（2 张可读 × 30），不可读母版一律不计', () => {
  const e = new T.HandoutEngine();
  const images = T.buildApprovedImages();
  e.ingest(T.buildScenarioStream({ images: images }));
  const counts = e.getDeliveredCounts();
  assert.deepEqual(counts, { G1: 60, G2: 60, G3: 60 });
  // 每组 4 个母版：2 个可读全交付，2 个不可读保留待补
  for (const gid of T.GROUPS) {
    const g = e.snapshotGroup(gid);
    assert.equal(g.handouts.length, 4);
    const readable = g.handouts.filter((h) => h.sourceReadable);
    const unreadable = g.handouts.filter((h) => !h.sourceReadable);
    assert.equal(readable.every((h) => h.delivered === 30 && h.pending.length === 0), true);
    assert.equal(unreadable.every((h) => h.delivered === 0 && h.unreadable === 30 && h.pending.length === 30), true);
    assert.equal(g.pendingCount, 60); // 仅不可读母版的 60 份挂待补
  }
  assert.equal(e.getConfirmedSequence().length, 180);
});

test('打不开原图的讲义不计入本组实发数，且不进入已确认序列', () => {
  const e = new T.HandoutEngine();
  e.approve({ type: 'approve', imageId: 'img-bad', imageName: '坏图', checksum: '0', readable: false });
  e.copy({ type: 'copy', imageId: 'img-bad', imageName: '坏图', targetGroup: 'G1', copies: 30, reason: '' });
  for (let i = 0; i < 30; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-bad', copyIndex: i, seq: i + 1, openable: false });
  }
  const g = e.snapshotGroup('G1');
  assert.equal(g.deliveredCount, 0);
  assert.equal(g.receiptCount, 30);
  assert.equal(g.pendingCount, 30);
  assert.equal(e.getConfirmedSequence().length, 0);

  // 即使回执自称 openable=true，母版不可读仍判定打不开
  e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-bad', copyIndex: 0, seq: 99, openable: true });
  assert.equal(e.snapshotGroup('G1').deliveredCount, 0);
});

test('重复领取回执幂等：不重复计数、确认序列不重复、待补不回弹', () => {
  const e = new T.HandoutEngine();
  e.approve({ type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true });
  e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' });
  for (let i = 0; i < 30; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: i + 1, openable: true });
  }
  assert.equal(e.snapshotGroup('G1').deliveredCount, 30);
  assert.equal(e.getConfirmedSequence().length, 30);
  // 整批重发一遍
  for (let i = 0; i < 30; i++) {
    const r = e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: 500 + i, openable: true });
    assert.equal(r.duplicated, true);
    assert.equal(r.reason, 'already-delivered');
  }
  assert.equal(e.snapshotGroup('G1').deliveredCount, 30);
  assert.equal(e.getConfirmedSequence().length, 30);
  assert.equal(e.snapshotGroup('G1').pendingCount, 0);
});

test('重复打包同一组同一母版幂等，不重复建槽', () => {
  const e = new T.HandoutEngine();
  e.approve({ type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true });
  const h1 = e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' });
  const h2 = e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' });
  assert.deepEqual(h2, h1);
  assert.equal(e.snapshotGroup('G1').handouts.length, 1);
});

// ---------------- 断线 / 重连：只补本组缺份 ----------------

test('一组中途断线只给该组留待补，重连后只补齐缺的那几份', () => {
  const e = new T.HandoutEngine();
  e.approve({ type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true });
  for (const g of T.GROUPS) {
    e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: g, copies: 30, reason: '' });
  }
  // G1 先领 12 份后断线
  for (let i = 0; i < 12; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: i + 1, openable: true });
  }
  e.markOffline('G1');
  assert.deepEqual(e.getState().offlineGroups, ['G1']);

  // 断线期间 G2/G3 全量领取，不受影响
  for (const g of ['G2', 'G3']) {
    for (let i = 0; i < 30; i++) {
      e.receipt({ type: 'receipt', groupId: g, imageId: 'img-ok', copyIndex: i, seq: 100 + i, openable: true });
    }
  }
  const g1Offline = e.snapshotGroup('G1');
  assert.equal(g1Offline.deliveredCount, 12);
  assert.equal(g1Offline.pendingCount, 18);
  assert.equal(e.getDeliveredCounts().G2, 30);

  // 重连：只列本组缺的 18 个槽位
  const recon = e.reconnect('G1');
  assert.equal(recon.online, true);
  assert.equal(recon.reconnects, 1);
  assert.deepEqual(recon.handouts[0].pending.map((p) => p.copyIndex), Array.from({ length: 18 }, (_, i) => i + 12));

  // 只补缺份 12..29
  for (let i = 12; i < 30; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: 300 + i, openable: true });
  }
  const g1 = e.snapshotGroup('G1');
  assert.equal(g1.deliveredCount, 30);
  assert.equal(g1.pendingCount, 0);
  assert.equal(g1.receiptCount, 30);

  // 再调一次 reconnect 无副作用
  const again = e.reconnect('G1');
  assert.equal(again.reconnects, 1);
  assert.deepEqual(e.getDeliveredCounts(), { G1: 30, G2: 30, G3: 30 });
  assert.equal(e.getConfirmedSequence().length, 90);
});

test('重连后重发已确认份被幂等跳过，实发与确认序列不变', () => {
  const e = new T.HandoutEngine();
  e.approve({ type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true });
  e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' });
  for (let i = 0; i < 30; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: i + 1, openable: true });
  }
  const seqBefore = e.getConfirmedSequence();
  e.markOffline('G1');
  e.reconnect('G1');
  // 网络层把 0..29 全量重发
  for (let i = 0; i < 30; i++) {
    e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: i, seq: 900 + i, openable: true });
  }
  assert.equal(e.snapshotGroup('G1').deliveredCount, 30);
  assert.deepEqual(e.getConfirmedSequence(), seqBefore);
});

// ---------------- 错误边界 ----------------

test('未签准母版不能打包、未打包组不能领、序号越界被拒', () => {
  const e = new T.HandoutEngine();
  assert.throws(() => e.copy({ type: 'copy', imageId: 'nope', imageName: 'x', targetGroup: 'G1', copies: 1, reason: '' }),
    /母版未签准/);
  e.approve({ type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true });
  assert.throws(() => e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'GX', copies: 1, reason: '' }),
    /未知学生小组/);
  e.copy({ type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' });
  assert.throws(() => e.receipt({ type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: 30, seq: 1, openable: true }),
    /副本序号越界/);
  assert.throws(() => e.receipt({ type: 'receipt', groupId: 'G2', imageId: 'img-ok', copyIndex: 0, seq: 1, openable: true }),
    /未打包此母版/);
});

test('ingest 遇到坏记录不中断后续处理，并汇总 skipped/errors', () => {
  const e = new T.HandoutEngine();
  const result = e.ingest([
    { type: 'approve', imageId: 'img-ok', imageName: '好图', checksum: '1', readable: true },
    { type: 'copy', imageId: 'img-ok', imageName: '好图', targetGroup: 'G1', copies: 30, reason: '' },
    { type: 'receipt', groupId: 'G1', imageId: 'img-missing', copyIndex: 0, seq: 1, openable: true }, // 未打包
    { type: 'receipt', groupId: 'G1', imageId: 'img-ok', copyIndex: 0, seq: 2, openable: true }      // 仍被处理
  ]);
  assert.equal(result.processed, 3);
  assert.equal(result.skipped, 1);
  assert.equal(result.errors[0].code, 'HANDOUT_NOT_PACKED');
  assert.equal(e.snapshotGroup('G1').deliveredCount, 1);
});

// ---------------- 性能预算 ----------------

test('200 并发回执：完整可读讲义交付 P95 <= 160ms', async () => {
  const e = new T.HandoutEngine();
  const report = await e.benchmarkConcurrency(200);
  assert.equal(report.n, 200);
  assert.equal(report.confirmedLength, 200);
  assert.deepEqual(report.deliveredCounts, { G1: 67, G2: 67, G3: 66 });
  assert.ok(report.p95Ms <= 160, `P95=${report.p95Ms}ms 超过 160ms 预算`);
  assert.equal(report.ok, true);
  assert.ok(report.p95Ms >= report.p50Ms);
  assert.ok(report.maxMs >= report.p95Ms);
});

test('注入每份 0.5ms 处理成本（模拟四核竞争）P95 仍在 160ms 内', async () => {
  const e = new T.HandoutEngine();
  const report = await e.benchmarkConcurrency(200, 0.5);
  assert.ok(report.p95Ms <= 160, `加压 P95=${report.p95Ms}ms`);
  assert.equal(report.confirmedLength, 200);
});
