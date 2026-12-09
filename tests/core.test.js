const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../src/core.js');

test('样例恰有 5000 个三通道交错片段且可复现', () => {
  const a = Core.buildFragments(5000, 20261209, 3);
  const b = Core.buildFragments(5000, 20261209, 3);
  assert.equal(a.length, 5000);
  assert.deepEqual(a, b);
  for (let i = 0; i < 5000; i++) {
    assert.equal(a[i].seq, i);
    assert.equal(a[i].lane, ['A', 'B', 'C'][i % 3]);
    assert.equal(a[i].laneSeq, Math.floor(i / 3));
    assert.ok(Number.isInteger(a[i].byte) && a[i].byte >= 0 && a[i].byte <= 255);
  }
  const dist = a.reduce((m, f) => (m[f.lane] = (m[f.lane] || 0) + 1, m), {});
  assert.deepEqual(dist, { A: 1667, B: 1667, C: 1666 });
  assert.equal(Core.fnv1aHex(Core.bytesFromFragments(a)), '4b7da765');
});

test('三种重演粒度的分片边界正确', () => {
  assert.equal(Core.buildChunkPlan(5000, 'byte').length, 5000);
  assert.ok(Core.buildChunkPlan(5000, 'byte').every((p) => p.count === 1));

  const s = Core.buildChunkPlan(5000, 'septet');
  assert.equal(s.length, 715);
  assert.equal(s.slice(0, 714).every((p) => p.count === 7), true);
  assert.equal(s[714].count, 2);
  assert.equal(s.reduce((n, p) => n + p.count, 0), 5000);

  const seg = Core.buildChunkPlan(5000, 'segment');
  assert.equal(seg.length, 1);
  assert.deepEqual(seg[0], { index: 0, start: 0, count: 5000 });
});

test('单字节重演：收齐 5000 字节且校验一致，确认后只生成一件副本', async () => {
  const eng = new Core.BoardEngine();
  const r = eng.startRound({ mode: 'byte' });
  assert.equal(r.status, 'receiving');
  assert.equal(r.totalBatches, 5000);
  assert.equal(r.chunkSizes[0], 1);
  await eng.fastForward(r.id);
  const done = eng.getState().activeRound;
  assert.equal(done.status, 'complete');
  assert.equal(done.receivedBytes, 5000);
  assert.equal(done.verified, true);
  assert.equal(done.checksum, '4b7da765');

  const before = eng.layerOrder.length;
  const res = eng.confirmRound(r.id);
  assert.equal(res.duplicated, false);
  assert.equal(res.object.kind, 'copy');
  assert.equal(res.object.name, r.copyName);
  assert.equal(res.object.objNo, before + 1);
  assert.equal(eng.layerOrder.length, before + 1);

  // 重复确认同一轮不会再多一件
  const again = eng.confirmRound(r.id);
  assert.equal(again.duplicated, true);
  assert.equal(again.object.id, res.object.id);
  assert.equal(eng.layerOrder.length, before + 1);
});

test('源件始终保留且校验不变', async () => {
  const eng = new Core.BoardEngine();
  const srcBefore = eng.getObject('src-sample');
  const checksumBefore = srcBefore.checksum;
  const layerBefore = eng.layerOrder.slice();
  const r = eng.startRound({ mode: 'segment' });
  await eng.fastForward(r.id);
  eng.confirmRound(r.id);
  const srcAfter = eng.getObject('src-sample');
  assert.equal(srcAfter.kind, 'source');
  assert.equal(srcAfter.checksum, checksumBefore);
  assert.deepEqual(eng.layerOrder.slice(0, layerBefore.length), layerBefore);
  assert.equal(eng.getState().sources.length, 3);
});

test('暂停后重复续收同一轮：轮次不变、进度续接、不产生多余物件', async () => {
  const eng = new Core.BoardEngine();
  const r = eng.startRound({ mode: 'septet' });
  // 让若干定时器节拍先跑一会儿
  await new Promise((res) => setTimeout(res, 60));
  const mid = eng.getState().activeRound;
  assert.ok(mid.appliedBatches > 0);
  const receivedAtPause = mid.receivedBytes;

  eng.pauseRound(r.id);
  const paused = eng.getState().activeRound;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.receivedBytes, receivedAtPause);

  // 连续重复续收
  for (let i = 0; i < 8; i++) eng.resumeRound(r.id);
  const resumed = eng.getState().activeRound;
  assert.equal(resumed.id, r.id);
  assert.equal(resumed.status, 'receiving');

  await eng.fastForward(r.id);
  const complete = eng.getState().activeRound;
  assert.equal(complete.status, 'complete');
  assert.equal(complete.receivedBytes, 5000);
  // 暂停前已收字节不丢失，最终字节流校验一致
  assert.equal(complete.verified, true);

  eng.confirmRound(r.id);
  eng.confirmRound(r.id);
  const copies = eng.getState().objects.filter((o) => o.kind === 'copy');
  assert.equal(copies.length, 1);
  assert.equal(eng.roundOrder.length, 1);
});

test('网络暂歇可恢复，且与明确取消在状态与事件码上可区分', async () => {
  const eng = new Core.BoardEngine();
  const r = eng.startRound({ mode: 'byte' });
  const stalled = eng.simulateStall(r.id, { durationMs: 40, autoResume: false });
  assert.equal(stalled.status, 'stalled');
  assert.equal(eng.getState().netState, 'stall');
  const stallLog = eng.logEntries.filter((e) => e.type === 'network:stall');
  assert.equal(stallLog.length, 1);
  assert.equal(stallLog[0].code, 'NETWORK_STALL');
  assert.equal(stallLog[0].recoverable, true);

  // 暂歇期间暂停/恢复语义安全
  eng.pauseRound(r.id);
  assert.equal(eng.getState().activeRound.status, 'paused');
  eng.resumeRound(r.id);
  assert.equal(eng.getState().activeRound.status, 'receiving');

  const recovered = eng.resolveStall(r.id);
  assert.equal(recovered.status, 'receiving');
  assert.equal(eng.getState().netState, 'ok');
  assert.ok(eng.logEntries.some((e) => e.type === 'network:resume'));

  await eng.fastForward(r.id);
  eng.confirmRound(r.id);
  assert.equal(eng.getState().objects.filter((o) => o.kind === 'copy').length, 1);

  // 第二轮：明确取消
  const r2 = eng.startRound({ mode: 'segment' });
  const cancelled = eng.cancelRound(r2.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelReason, 'user-explicit-abort');
  const cancelLog = eng.logEntries.find((e) => e.type === 'round:cancel');
  assert.equal(cancelLog.code, 'USER_CANCEL');
  assert.throws(() => eng.confirmRound(r2.id), /尚未收齐/);
  assert.equal(eng.getState().objects.filter((o) => o.kind === 'copy').length, 1);
  assert.equal(eng.activeRoundId, null);

  const kinds = eng.getState().rounds.flatMap((x) => x.interrupts.map((i) => i.kind));
  assert.ok(kinds.includes('network-stall'));
  assert.ok(kinds.includes('user-cancel'));
  assert.notEqual(kinds.find((k) => k === 'network-stall'), kinds.find((k) => k === 'user-cancel'));
});

test('取消后可开新一轮；取消不占用副本序号，确认后下一副本号递增', async () => {
  const eng = new Core.BoardEngine();
  const r1 = eng.startRound({ mode: 'segment', copyName: '自定义名-甲' });
  eng.cancelRound(r1.id);
  const r2 = eng.startRound({ mode: 'byte' });
  assert.notEqual(r2.id, r1.id);
  assert.equal(r2.copyName, '交错片段样例·副本01'); // 取消轮未产生物件，不占序号
  await eng.fastForward(r2.id);
  eng.confirmRound(r2.id);
  assert.equal(eng.getState().draft.copyName, '交错片段样例·副本02');

  const r3 = eng.startRound({ mode: 'segment' });
  assert.equal(r3.copyName, '交错片段样例·副本02');
  await eng.fastForward(r3.id);
  const res = eng.confirmRound(r3.id);
  assert.equal(res.object.name, r3.copyName);
  assert.equal(eng.roundOrder.length, 3);
  assert.equal(eng.getState().rounds[0].status, 'cancelled');
  assert.equal(eng.getState().objects.filter((o) => o.kind === 'copy').length, 2);
});

test('物件号始终等于图层顺序（底→顶），图层重排后同步', () => {
  const eng = new Core.BoardEngine();
  // 初始三个源件 No.1..3
  assert.deepEqual(eng.getState().objects.map((o) => o.objNo), [1, 2, 3]);
  const r = eng.startRound({ mode: 'segment' });
  // segment 立即排队；手动排空
  return eng.fastForward(r.id).then(() => {
    const res = eng.confirmRound(r.id);
    assert.equal(res.object.objNo, 4);
    eng.moveLayer(res.object.id, 'bottom');
    const state = eng.getState();
    assert.deepEqual(state.layerOrder[0], res.object.id);
    assert.deepEqual(state.objects.map((o) => o.objNo), [1, 2, 3, 4]);
    assert.equal(state.objects[0].id, res.object.id);
    // DOM 顺序约定由 UI 按 layerOrder 渲染，这里校验数据不变量
    assert.deepEqual(state.objects.map((o) => o.id), state.layerOrder);
  });
});

test('800 个短动作队列：吞吐 >= 800/s 且清空 <= 500ms', async () => {
  const eng = new Core.BoardEngine();
  const report = await eng.benchmarkActions(800);
  assert.equal(report.n, 800);
  assert.ok(report.ratePerSecond >= 800, `rate=${report.ratePerSecond}`);
  assert.ok(report.drainMs <= 500, `drainMs=${report.drainMs}`);
  assert.equal(report.ok, true);
  assert.equal(eng.queue.pending, 0);
  assert.ok(eng.queue.processed >= 800);
});

test('队列在突发入队下不丢动作且按序执行', async () => {
  const q = new Core.ActionQueue();
  const order = [];
  for (let i = 0; i < 2000; i++) q.enqueue(((x) => () => order.push(x))(i));
  await q.drained();
  assert.equal(order.length, 2000);
  assert.deepEqual(order, Array.from({ length: 2000 }, (_, i) => i));
});
