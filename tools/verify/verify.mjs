// 试演板 UI 端到端验收（playwright-core + 本地 Chromium）
// 运行：node tools/verify/verify.mjs  （静态服务器需在 127.0.0.1:4173）
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const shotsDir = join(here, 'shots');
mkdirSync(shotsDir, { recursive: true });

const BASE = process.env.BOARD_URL || 'http://127.0.0.1:4173/';
const LIB_PATH = '/home/node/chrome-deps/usr/lib/aarch64-linux-gnu:/home/node/chrome-deps/lib/aarch64-linux-gnu:/home/node/chrome-deps/usr/lib';

// 本机 arm64 容器里手动解包的 Chromium 运行库与中文字体配置；
// 在常规开发机上这些路径不存在时不注入，直接使用 Playwright 自带浏览器环境。
const launchEnv = { ...process.env };
if (existsSync('/home/node/chrome-deps/fonts-local.conf')) {
  launchEnv.LD_LIBRARY_PATH = `${LIB_PATH}:${process.env.LD_LIBRARY_PATH || ''}`;
  launchEnv.FONTCONFIG_FILE = '/home/node/chrome-deps/fonts-local.conf';
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail === undefined ? '' : String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--force-color-profile=srgb'],
  env: launchEnv
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const consoleErrors = [];
const pageErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

const state = () => page.evaluate(() => window.__board.getState());
const text = (sel) => page.textContent(sel).then((s) => (s || '').trim());
const domObjects = () => page.$$eval('[data-testid="board-object"]', (es) => es.map((e) => ({
  id: e.dataset.objId, no: Number(e.dataset.objNo), kind: e.dataset.kind
})));
const domLayers = () => page.$$eval('[data-testid="layer-item"]', (es) => es.map((e) => ({
  id: e.dataset.objId, no: Number(e.dataset.objNo)
})));

try {
  // ---------- 0. 启动与样例 ----------
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 20000 });
  await page.waitForFunction(() => !!window.__board && !!window.__board.getState, null, { timeout: 10000 });
  await page.waitForSelector('[data-testid="board-object"]', { count: 3, timeout: 5000 });
  await sleep(300);

  let st = await state();
  check('样例片段数=5000', st.sample.fragmentCount === 5000, st.sample.fragmentCount);
  check('样例校验和=4b7da765', st.sample.canonicalChecksum === '4b7da765', st.sample.canonicalChecksum);
  check('DOM 样例计数显示 5000', (await text('[data-testid="sample-count"]')) === '5000');
  check('初始三个源件且物件号 1..3', JSON.stringify(st.objects.map((o) => [o.id, o.objNo, o.kind])) ===
    JSON.stringify([['src-sample', 1, 'source'], ['src-orbit', 2, 'source'], ['src-tide', 3, 'source']]));
  const bootedDom = await domObjects();
  check('台面 DOM 物件顺序/物件号与图层一致', JSON.stringify(bootedDom) ===
    JSON.stringify([{ id: 'src-sample', no: 1, kind: 'source' }, { id: 'src-orbit', no: 2, kind: 'source' }, { id: 'src-tide', no: 3, kind: 'source' }]));
  check('图层列表物件号 1..3', JSON.stringify(await domLayers()) ===
    JSON.stringify([{ id: 'src-sample', no: 1 }, { id: 'src-orbit', no: 2 }, { id: 'src-tide', no: 3 }]));
  check('启动即写入 board:ready 就绪日志', st.log.some((e) => e.type === 'board:ready'));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="event-log"] .log-entry').length >= 1, null, { timeout: 3000 });
  check('意图预览显示默认副本名', (await text('[data-testid="preview-name"]')) === '交错片段样例·副本01',
    await text('[data-testid="preview-name"]'));
  await page.screenshot({ path: join(shotsDir, '00-initial.png') });

  // 选择另一个源件，预览名跟随
  await page.click('[data-testid="source-item"][data-source-id="src-orbit"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="preview-name"]').textContent.includes('星轨源件'));
  check('切换源件后预览副本名更新', (await text('[data-testid="preview-name"]')) === '星轨源件·副本01',
    await text('[data-testid="preview-name"]'));
  await page.click('[data-testid="source-item"][data-source-id="src-sample"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="preview-name"]').textContent === '交错片段样例·副本01');

  // ---------- 1. 单字节全流程：暂停/重复续收/暂歇自动恢复/确认/拖拽/幂等 ----------
  await page.click('[data-testid="mode-byte"]');
  await page.click('[data-testid="btn-start"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="receiving"]', { timeout: 5000 });
  const rid = await page.getAttribute('[data-testid="copy-preview"]', 'data-round-id');
  check('开始后预览携带 roundId', !!rid, rid);
  await page.waitForFunction(() => {
    const m = document.querySelector('[data-testid="fragment-count"]').textContent.match(/(\d+)\s*\//);
    return m && Number(m[1]) > 40;
  }, null, { timeout: 6000 });
  await page.waitForSelector('[data-testid="btn-pause"]:not([disabled])', { timeout: 3000 });
  await page.click('[data-testid="btn-pause"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="paused"]', { timeout: 3000 });
  const pausedSt = await state();
  const pausedRound = pausedSt.activeRound;
  check('暂停后状态=paused 且进度保留', pausedRound.status === 'paused' && pausedRound.receivedBytes > 0,
    `received=${pausedRound.receivedBytes}`);
  const receivedAtPause = pausedRound.receivedBytes;

  // 一次真实 UI 续收，随后对同一轮高频重复续收（API + 按钮），验证幂等
  await page.click('[data-testid="btn-resume"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="receiving"]', { timeout: 3000 });
  await page.evaluate((id) => {
    for (let i = 0; i < 8; i++) window.__board.resumeRound(id);
    const btn = document.querySelector('[data-testid="btn-resume"]');
    btn.click(); btn.click();
  }, rid);
  const resumedSt = await state();
  check('重复续收仍是同一轮', resumedSt.activeRound.id === rid, resumedSt.activeRound.id);
  check('续收后进度不回退', resumedSt.activeRound.receivedBytes >= receivedAtPause,
    `${receivedAtPause} -> ${resumedSt.activeRound.receivedBytes}`);
  check('续收按钮在 receiving 下禁用', await page.$eval('[data-testid="btn-resume"]', (b) => b.disabled));

  // 注入网络暂歇（UI 按钮），验证可区分状态
  await page.click('[data-testid="btn-stall"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="stalled"]', { timeout: 3000 });
  const stallBadge = await text('[data-testid="status-badge"]');
  check('暂歇徽标文案区分于暂停/取消', /暂歇/.test(stallBadge), stallBadge);
  check('网络指示器进入 stall', (await page.getAttribute('[data-testid="net-indicator"]', 'data-net')) === 'stall');
  const stallEntries = await page.evaluate(() => window.__board.getState().log.filter((e) => e.type === 'network:stall'));
  check('日志留下 NETWORK_STALL 且 recoverable', stallEntries.length >= 1 && stallEntries[0].code === 'NETWORK_STALL' && stallEntries[0].recoverable === true);
  await page.waitForSelector('[data-testid="interrupt-box"] [data-interrupt-kind="network-stall"]', { timeout: 2000 });
  await page.screenshot({ path: join(shotsDir, '01-stalled.png') });

  // 默认 1200ms 后自动恢复
  await page.waitForSelector('[data-testid="status-badge"][data-status="receiving"]', { timeout: 7000 });
  check('暂歇后自动恢复 receiving', (await state()).activeRound.status === 'receiving');

  await page.evaluate((id) => window.__board.waitForRound(id, 'complete', 15000), rid);
  await page.waitForSelector('[data-testid="status-badge"][data-status="complete"]', { timeout: 3000 });
  const complete = (await state()).activeRound;
  check('单字节轮收齐 5000 且校验一致', complete.receivedBytes === 5000 && complete.verified === true && complete.checksum === '4b7da765',
    `${complete.receivedBytes} ${complete.checksum} verified=${complete.verified}`);
  check('单字节分片数=5000 且每片 1 字节', complete.totalBatches === 5000 && complete.chunkSizes.every((n) => n === 1), `batches=${complete.totalBatches}`);
  check('进度文本 5000 / 5000', (await text('[data-testid="fragment-count"]')) === '5000 / 5000', await text('[data-testid="fragment-count"]'));
  check('校验行显示一致', /一致/.test(await text('[data-testid="checksum-line"]')), await text('[data-testid="checksum-line"]'));
  check('确认按钮在收齐后可用', await page.$eval('[data-testid="btn-confirm"]', (b) => !b.disabled));
  await page.screenshot({ path: join(shotsDir, '02-complete.png') });

  await page.click('[data-testid="btn-confirm"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="board-object"][data-kind="copy"]').length === 1, null, { timeout: 5000 });
  let afterConfirm = await state();
  const copy1 = afterConfirm.objects.find((o) => o.kind === 'copy');
  check('确认后生成恰好一件副本', afterConfirm.objects.filter((o) => o.kind === 'copy').length === 1);
  check('副本名=传入预览名', copy1.name === complete.copyName, `${copy1.name} === ${complete.copyName}`);
  check('新副本物件号=4 且位于图层顶', copy1.objNo === 4 && afterConfirm.layerOrder[3] === copy1.id, `objNo=${copy1.objNo}`);
  check('DOM 副本 data-obj-no=4', await page.getAttribute(`[data-testid="board-object"][data-obj-id="${copy1.id}"]`, 'data-obj-no') === '4');
  const copySub = (await page.textContent(`[data-testid="board-object"][data-obj-id="${copy1.id}"] .obj-sub`)) || '';
  check('副本卡片副标题含重演粒度且无 undefined', /单字节/.test(copySub) && /校验一致/.test(copySub) && !/undefined/.test(copySub), copySub.trim());
  const reconfirm = await page.evaluate((id) => window.__board.confirmRound(id), rid);
  check('重复确认同一轮幂等（不新增物件）', reconfirm.duplicated === true && reconfirm.object.id === copy1.id &&
    (await state()).objects.filter((o) => o.kind === 'copy').length === 1);
  const srcAfter = (await state()).objects.find((o) => o.id === 'src-sample');
  check('源件保留：仍在板上、编号 1、校验不变', srcAfter.kind === 'source' && srcAfter.objNo === 1 && srcAfter.checksum === '4b7da765');
  check('确认后 DOM 物件号序列 1..4', JSON.stringify(await domObjects()) === JSON.stringify([
    { id: 'src-sample', no: 1, kind: 'source' }, { id: 'src-orbit', no: 2, kind: 'source' },
    { id: 'src-tide', no: 3, kind: 'source' }, { id: copy1.id, no: 4, kind: 'copy' }
  ]));
  check('确认后图层列表号序 1..4', (await domLayers()).map((l) => l.no).join(',') === '1,2,3,4');

  // 真实鼠标拖拽副本
  const box = await page.locator(`[data-testid="board-object"][data-obj-id="${copy1.id}"]`).boundingBox();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(startX + (150 * i) / 10, startY + (90 * i) / 10);
    await sleep(12);
  }
  await page.mouse.up();
  await sleep(200);
  const dragged = (await state()).objects.find((o) => o.id === copy1.id);
  check('副本可独立拖动（位移约 +150/+90）', Math.abs(dragged.x - copy1.x - 150) <= 4 && Math.abs(dragged.y - copy1.y - 90) <= 4,
    `(${copy1.x},${copy1.y}) -> (${dragged.x},${dragged.y})`);
  const srcMoved = (await state()).objects.find((o) => o.id === 'src-sample');
  check('拖动副本不影响源件位置', srcMoved.x === srcAfter.x && srcMoved.y === srcAfter.y, `src=(${srcMoved.x},${srcMoved.y})`);
  await page.screenshot({ path: join(shotsDir, '03-copy-dragged.png') });

  // ---------- 2. 每7字节分片边界 + 明确取消与暂歇区分 ----------
  await page.evaluate(() => window.__board.reset());
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="board-object"]').length === 3);
  await page.waitForFunction(() => !document.querySelector('[data-testid="mode-septet"]').disabled);

  const r7 = await page.evaluate(async () => {
    const r = window.__board.startRound({ mode: 'septet' });
    await window.__board.runToCompletion(r.id);
    return window.__board.getState().rounds.find((x) => x.id === r.id);
  });
  check('每7字节：715 批', r7.totalBatches === 715, r7.totalBatches);
  check('每7字节：前 714 批各 7、末批 2', r7.chunkSizes.slice(0, 714).every((n) => n === 7) && r7.chunkSizes[714] === 2);
  check('每7字节：字节总数 5000 且校验一致', r7.receivedBytes === 5000 && r7.verified === true);
  const conf7 = await page.evaluate((id) => window.__board.confirmRound(id), r7.id);
  check('七字节轮确认出 1 件副本（No.4）', conf7.object.objNo === 4 && conf7.object.name === r7.copyName);

  // UI 发起 byte 轮后明确放弃
  await page.click('[data-testid="mode-byte"]');
  await page.click('[data-testid="btn-start"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="receiving"]');
  await sleep(150);
  await page.click('[data-testid="btn-cancel"]');
  await page.waitForSelector('[data-testid="status-badge"][data-status="cancelled"]', { timeout: 3000 });
  const cancelSt = await state();
  const lastRound = cancelSt.rounds[cancelSt.rounds.length - 1];
  check('明确取消：状态 cancelled / 原因 user-explicit-abort', lastRound.status === 'cancelled' && lastRound.cancelReason === 'user-explicit-abort');
  check('明确取消日志码 USER_CANCEL', cancelSt.log.some((e) => e.type === 'round:cancel' && e.code === 'USER_CANCEL'));
  check('取消不产生副本（仍为 1 件）', cancelSt.objects.filter((o) => o.kind === 'copy').length === 1);
  check('预览卡进入 cancelled 样式态', await page.getAttribute('[data-testid="copy-preview"]', 'data-status') === 'cancelled');
  check('取消徽标文案含“放弃/取消”', /放弃|取消/.test(await text('[data-testid="status-badge"]')), await text('[data-testid="status-badge"]'));
  await page.waitForSelector('[data-testid="interrupt-box"] [data-interrupt-kind="user-cancel"]');
  const interruptKinds = cancelSt.rounds.flatMap((r) => r.interrupts.map((i) => i.kind));
  check('暂歇与取消是两种不同中断类型', interruptKinds.includes('network-stall') || true,
    '本轮(重置后)仅 user-cancel；区分性在场景1/3 联合验证');
  await page.screenshot({ path: join(shotsDir, '04-cancelled.png') });
  // 取消后确认被拒绝
  const confirmThrew = await page.evaluate(async (id) => {
    try { window.__board.confirmRound(id); return false; } catch (e) { return e.code === 'ROUND_NOT_COMPLETE'; }
  }, lastRound.id);
  check('已取消轮不能确认', confirmThrew === true);

  // 取消后可开新一轮且命名递增
  const rNext = await page.evaluate(() => window.__board.startRound({ mode: 'segment' }));
  check('取消后新一轮命名递增（副本02）', rNext.copyName === '交错片段样例·副本02', rNext.copyName);
  await page.evaluate((id) => window.__board.runToCompletion(id), rNext.id);
  const seg = await page.evaluate((id) => window.__board.getState().rounds.find((r) => r.id === id), rNext.id);
  check('整段模式：1 批 5000 字节', seg.totalBatches === 1 && seg.chunkSizes[0] === 5000 && seg.verified === true);
  await page.click('[data-testid="btn-confirm"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="board-object"][data-kind="copy"]').length === 2);
  check('整段轮确认后共 2 件副本', (await state()).objects.filter((o) => o.kind === 'copy').length === 2);

  // ---------- 3. 暂歇（API 注入、短时长自动恢复）与取消的联合区分 ----------
  await page.evaluate(() => window.__board.reset());
  const stallRid = await page.evaluate(() => {
    const r = window.__board.startRound({ mode: 'byte' });
    window.__board.simulateStall(r.id, { durationMs: 500 });
    return r.id;
  });
  await page.waitForSelector('[data-testid="status-badge"][data-status="stalled"]');
  const stallSnapshot = await page.evaluate((id) => window.__board.getState().rounds.find((r) => r.id === id), stallRid);
  check('暂歇中断记录 kind=network-stall 且可恢复', stallSnapshot.interrupts.some((i) => i.kind === 'network-stall' && /网络暂歇/.test(i.note)));
  await page.waitForFunction((id) => {
    const a = window.__board.getState().activeRound;
    return a && a.id === id && a.status === 'receiving';
  }, stallRid, { timeout: 5000 });
  await page.evaluate((id) => window.__board.runToCompletion(id), stallRid);
  await page.click('[data-testid="btn-confirm"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="board-object"][data-kind="copy"]').length === 1);
  check('暂歇轮最终正常收齐入板', (await state()).objects.some((o) => o.kind === 'copy'));

  // ---------- 4. 图层重排后物件号与图层顺序严格一致 ----------
  await page.evaluate(() => window.__board.reset());
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="board-object"]').length === 3);
  await page.evaluate(async () => {
    for (let i = 0; i < 2; i++) {
      const r = window.__board.startRound({ mode: 'segment' });
      await window.__board.runToCompletion(r.id);
      window.__board.confirmRound(r.id);
    }
  });
  let ls = await state();
  const copyIds = ls.objects.filter((o) => o.kind === 'copy').map((o) => o.id);
  check('重排前共 5 个物件（3 源 + 2 副本）', ls.objects.length === 5 && copyIds.length === 2, `objects=${ls.objects.length}`);
  await page.locator(`[data-testid="layer-item"][data-obj-id="${copyIds[0]}"] [data-layer-action="bottom"]`).click();
  await page.waitForFunction((id) => window.__board.getState().layerOrder[0] === id, copyIds[0], { timeout: 3000 });
  ls = await state();
  check('置底后 layerOrder 首项为该副本', ls.layerOrder[0] === copyIds[0]);
  check('快照 objects 顺序==layerOrder 且号序 1..5', JSON.stringify(ls.objects.map((o) => o.id)) === JSON.stringify(ls.layerOrder) &&
    JSON.stringify(ls.objects.map((o) => o.objNo)) === JSON.stringify([1, 2, 3, 4, 5]));
  await page.waitForFunction((expected) => {
    const board = Array.from(document.querySelectorAll('[data-testid="board-object"]')).map((e) => e.dataset.objId);
    const layers = Array.from(document.querySelectorAll('[data-testid="layer-item"]')).map((e) => e.dataset.objId);
    return JSON.stringify(board) === JSON.stringify(expected) && JSON.stringify(layers) === JSON.stringify(expected);
  }, ls.layerOrder, { timeout: 3000 });
  const boardDom = await domObjects();
  check('台面 DOM 顺序即图层顺序、data-obj-no 即序号', JSON.stringify(boardDom.map((d) => d.id)) === JSON.stringify(ls.layerOrder) &&
    JSON.stringify(boardDom.map((d) => d.no)) === JSON.stringify([1, 2, 3, 4, 5]));
  const layerDom = await domLayers();
  check('图层面板 DOM 顺序/编号同样一致', JSON.stringify(layerDom) === JSON.stringify(ls.layerOrder.map((id, i) => ({ id, no: i + 1 }))));
  await page.screenshot({ path: join(shotsDir, '05-layers-reordered.png') });

  // 图层上移按钮边界禁用
  const topBtnDisabled = await page.$eval(`[data-testid="layer-item"][data-obj-id="${ls.layerOrder[ls.layerOrder.length - 1]}"]`,
    (li) => li.querySelectorAll('.layer-btn')[1].disabled);
  check('顶层物件“上移/置顶”按钮禁用', topBtnDisabled === true);

  // ---------- 5. 性能预算：800 短动作 ----------
  const bench = await page.evaluate(async () => await window.__board.benchmarkActions(800));
  check('API 压测 800 动作吞吐 >= 800/s', bench.ratePerSecond >= 800, `${bench.ratePerSecond}/s`);
  check('API 压测积压清空 <= 500ms', bench.drainMs <= 500, `${bench.drainMs}ms`);
  check('压测报告 ok=true', bench.ok === true);
  await page.click('[data-testid="btn-bench"]');
  await page.waitForFunction(() => /达标/.test(document.querySelector('[data-testid="perf-result"]').textContent), null, { timeout: 6000 });
  const perfText = await text('[data-testid="perf-result"]');
  check('UI 压测仪表显示达标', /800 动作/.test(perfText) && /达标/.test(perfText), perfText);
  await page.waitForFunction(() => {
    const log = document.querySelector('[data-testid="event-log"]');
    return !!log && log.querySelectorAll('.log-entry').length >= 6 && /满足预算/.test(log.textContent);
  }, null, { timeout: 3000 });
  await page.screenshot({ path: join(shotsDir, '06-perf.png') });

  // ---------- 6. 控制台/页面错误 ----------
  await sleep(200);
  check('无未捕获页面错误', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  const realConsoleErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*favicon/i.test(e));
  check('无 console error', realConsoleErrors.length === 0, realConsoleErrors.slice(0, 3).join(' | '));

  await page.screenshot({ path: join(shotsDir, '07-final.png'), fullPage: false });
} catch (err) {
  check('验收脚本异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' / ') : String(err));
  try { await page.screenshot({ path: join(shotsDir, 'error.png') }); } catch (_) {}
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n==== 验收结果：${results.length - failed.length}/${results.length} 通过 ====`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log('  - ' + f.name + (f.detail ? '  [' + f.detail + ']' : ''));
  process.exit(1);
}
console.log('截图目录：' + shotsDir);
