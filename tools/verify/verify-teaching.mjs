// 讲义分发后台端到端验收（playwright-core + 本地 Chromium）
// 运行：node tools/verify/verify-teaching.mjs  （静态服务器需在 127.0.0.1:4173）
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const shotsDir = join(here, 'shots');
mkdirSync(shotsDir, { recursive: true });

const BASE = process.env.BOARD_URL || 'http://127.0.0.1:4173/teaching.html';
const LIB_PATH = '/home/node/chrome-deps/usr/lib/aarch64-linux-gnu:/home/node/chrome-deps/lib/aarch64-linux-gnu:/home/node/chrome-deps/usr/lib';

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
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
const consoleErrors = [];
const pageErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

const state = () => page.evaluate(() => window.__teaching.getState());

try {
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 20000 });
  await page.waitForFunction(() => !!window.__teaching && !!window.__teaching.getState, null, { timeout: 10000 });
  await page.waitForSelector('[data-testid="group-card"]', { count: 3, timeout: 5000 });

  // ---------- 0. 启动：4 张已签准母版（2 可读 / 2 打不开），三组空看板 ----------
  let st = await state();
  check('已签准母版 4 张', st.images.length === 4, st.images.length);
  check('可读母版恰为 aurora/orbit', JSON.stringify(st.images.filter((i) => i.readable).map((i) => i.imageId)) ===
    JSON.stringify(['img-aurora', 'img-orbit']));
  check('母版图名含转义敏感字符', st.images.some((i) => /[\\|\n\r]/.test(i.imageName)));
  check('三组实发初始为 0', Object.values(st.deliveredCounts).every((n) => n === 0));
  check('三组看板卡片齐全', (await page.$$('[data-testid="group-card"]')).length === 3);
  check('母版 DOM 含 4 项', (await page.$$('[data-testid="master-list"] .t-master-item')).length === 4);
  await page.screenshot({ path: join(shotsDir, 't0-initial.png') });

  // ---------- 1. 单组单母版：打包 30、领取、实发口径 ----------
  await page.evaluate(() => {
    const t = window.__teaching;
    t.pack('G1', 'img-aurora');
    t.receiveAll('G1', 'img-aurora');
  });
  st = await state();
  const g1 = st.groups.find((g) => g.groupId === 'G1');
  check('G1 aurora 打包 30 且实发 30', g1.handouts[0].copies === 30 && g1.deliveredCount === 30,
    `copies=${g1.handouts[0].copies} delivered=${g1.deliveredCount}`);
  check('G1 待补清零', g1.pendingCount === 0);
  check('槽位 DOM 渲染 30 个已实发', await page.$eval('[data-group-id="G1"] [data-testid="slot-grid"]',
    (el) => el.querySelectorAll('.t-slot-delivered').length) === 30);

  // 不可读母版：30 份回执全部不计实发
  await page.evaluate(() => {
    const t = window.__teaching;
    t.pack('G1', 'img-tide');
    t.receiveAll('G1', 'img-tide');
  });
  st = await state();
  const g1b = st.groups.find((g) => g.groupId === 'G1');
  const tide = g1b.handouts.find((h) => h.imageId === 'img-tide');
  check('打不开母版实发 0、30 份全部 unreadable', tide.delivered === 0 && tide.unreadable === 30);
  check('打不开母版 30 份保留待补', tide.pending.length === 30);
  check('G1 总实发仍为 30（坏图不计）', g1b.deliveredCount === 30, g1b.deliveredCount);
  check('已确认序列只含可读母版 30 条', st.confirmed.length === 30);

  // ---------- 2. 断线 / 重连：只补本组缺份 ----------
  await page.evaluate(() => {
    const t = window.__teaching;
    t.pack('G2', 'img-aurora');
    // G2 只领前 12 份
    const handout = t.getEngine().groupState.get('G2').handouts.get('img-aurora');
    for (const it of handout.items.values()) {
      if (it.copyIndex < 12) t.receive('G2', 'img-aurora', it.copyIndex, true);
    }
    t.markOffline('G2');
  });
  st = await state();
  const g2off = st.groups.find((g) => g.groupId === 'G2');
  check('G2 断线后标记 offline', g2off.online === false);
  check('G2 断线保留 18 份待补', g2off.pendingCount === 18, g2off.pendingCount);
  check('后台离线组列表含 G2', JSON.stringify(st.offlineGroups) === JSON.stringify(['G2']));
  check('断线卡片 DOM 带 offline 态', await page.$eval('[data-group-id="G2"]', (el) => el.dataset.online) === 'false');
  await page.screenshot({ path: join(shotsDir, 't1-g2-offline.png') });

  // G3 在 G2 断线期间全量领取，不受影响
  await page.evaluate(() => {
    const t = window.__teaching;
    t.pack('G3', 'img-aurora');
    t.receiveAll('G3', 'img-aurora');
  });
  st = await state();
  check('G2 断线期间 G3 照常实发 30', st.deliveredCounts.G3 === 30);

  // G2 重连，只补 12..29
  const recon = await page.evaluate(() => {
    const t = window.__teaching;
    const r = t.reconnect('G2');
    const handout = t.getEngine().groupState.get('G2').handouts.get('img-aurora');
    for (const it of handout.items.values()) {
      if (it.status === 'pending') t.receive('G2', 'img-aurora', it.copyIndex, true);
    }
    return r;
  });
  check('重连返回缺 18 槽位', recon.handouts[0].pending.length === 18 &&
    recon.handouts[0].pending.every((p, i) => p.copyIndex === i + 12));
  st = await state();
  const g2done = st.groups.find((g) => g.groupId === 'G2');
  check('G2 补齐后实发 30、待补 0', g2done.deliveredCount === 30 && g2done.pendingCount === 0,
    `delivered=${g2done.deliveredCount} pending=${g2done.pendingCount}`);
  check('G2 重连次数=1', g2done.reconnects === 1);

  // 重发已确认份幂等
  const before = await state();
  await page.evaluate(() => {
    const t = window.__teaching;
    const handout = t.getEngine().groupState.get('G2').handouts.get('img-aurora');
    for (const it of handout.items.values()) t.receive('G2', 'img-aurora', it.copyIndex, true);
  });
  const after = await state();
  check('全量重发回执后 G2 实发不膨胀', after.deliveredCounts.G2 === before.deliveredCounts.G2);
  check('全量重发后已确认序列不变', JSON.stringify(after.confirmed) === JSON.stringify(before.confirmed));

  // ---------- 3. 完整场景消息流（重置后一键跑） ----------
  await page.evaluate(() => window.__teaching.reset());
  await page.evaluate(() => window.__teaching.runScenario());
  st = await state();
  check('完整场景三组实发各 60（2 可读母版 ×30）', JSON.stringify(st.deliveredCounts) === JSON.stringify({ G1: 60, G2: 60, G3: 60 }),
    JSON.stringify(st.deliveredCounts));
  check('完整场景已确认序列 180 条', st.confirmed.length === 180);
  check('每组待补 60（两张打不开母版）', st.groups.every((g) => g.pendingCount === 60));
  check('已确认序列按 seq 单调', st.confirmed.every((c, i, a) => i === 0 || a[i - 1].seq < c.seq));
  await page.screenshot({ path: join(shotsDir, 't2-full-scenario.png') });

  // ---------- 4. 消息流任意字节分包对账 ----------
  const modes = ['whole', 'byte', 'random'];
  for (const mode of modes) {
    const r = await page.evaluate(async (m) => {
      const sel = document.querySelector('[data-testid="chunk-mode"]');
      sel.value = m;
      await window.__teaching.streamCheck();
      return {
        status: document.querySelector('[data-testid="stream-status"]').textContent,
        report: document.querySelector('[data-testid="stream-report"]').textContent
      };
    }, mode);
    check(`分包[${mode}] 与整串解析分毫不差`, r.status.includes('一致') && !r.status.includes('不'), r.status);
    check(`分包[${mode}] 报告含三组实发 60/60/60`, r.report.includes('60 / 60 / 60'), r.report.slice(0, 80));
  }

  // 全量切点校验（每字节位置切两包）
  await page.selectOption('[data-testid="chunk-mode"]', 'split');
  await page.click('[data-testid="btn-stream-run"]');
  await page.waitForFunction(() => {
    const s = document.querySelector('[data-testid="stream-status"]').textContent;
    return s.includes('一致') || s.includes('失败');
  }, null, { timeout: 60000 });
  const splitStatus = await page.textContent('[data-testid="stream-status"]');
  const splitReport = await page.textContent('[data-testid="stream-report"]');
  check('每字节位置切两包全部对账一致', splitStatus.includes('一致') && !splitStatus.includes('不'), splitStatus);
  const cutMatch = splitReport.match(/校验切点\s*(\d+)/);
  check('全量切点数量 > 10000', cutMatch && Number(cutMatch[1]) > 10000, cutMatch ? cutMatch[1] : 'none');
  await page.screenshot({ path: join(shotsDir, 't3-stream-split.png') });

  // ---------- 5. P95 性能预算 ----------
  const bench = await page.evaluate(() => window.__teaching.benchmark(200));
  check('200 并发回执全部确认', bench.confirmedLength === 200 && bench.n === 200);
  check('P95 <= 160ms', bench.p95Ms <= 160, `P95=${bench.p95Ms}ms`);
  check('压测 ok=true', bench.ok === true);
  check('压测实发 67/67/66', JSON.stringify(bench.deliveredCounts) === JSON.stringify({ G1: 67, G2: 67, G3: 66 }));

  await page.click('[data-testid="btn-bench"]');
  await page.waitForFunction(() => /达标/.test(document.querySelector('[data-testid="bench-result"]').textContent), null, { timeout: 15000 });
  const benchText = await page.textContent('[data-testid="bench-result"]');
  check('UI 压测仪表显示达标且含 P95', /P95/.test(benchText) && /达标/.test(benchText), benchText);

  // ---------- 6. 控制台 / 页面错误 ----------
  await sleep(200);
  check('无未捕获页面错误', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  const realErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*favicon/i.test(e));
  check('无 console error', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  await page.screenshot({ path: join(shotsDir, 't4-final.png') });
} catch (err) {
  check('验收脚本异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' / ') : String(err));
  try { await page.screenshot({ path: join(shotsDir, 't-error.png') }); } catch (_) {}
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n==== 讲义后台验收：${results.length - failed.length}/${results.length} 通过 ====`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log('  - ' + f.name + (f.detail ? '  [' + f.detail + ']' : ''));
  process.exit(1);
}
console.log('截图目录：' + shotsDir);
