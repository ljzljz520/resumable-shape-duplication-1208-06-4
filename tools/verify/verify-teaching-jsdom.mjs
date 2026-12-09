// 讲义分发后台 UI 验证（jsdom 加载真实 teaching.html / teaching.js / teaching-app.js）
// 运行：node tools/verify/verify-teaching-jsdom.mjs
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFile(join(root, p), 'utf8');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail === undefined ? '' : String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  — ' + detail : ''}`);
}
const flush = () => new Promise((r) => setTimeout(r, 0));

async function buildDom() {
  const html = await read('teaching.html');
  const teachingJs = await read('src/teaching.js');
  const appJs = await read('src/teaching-app.js');
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:4173/teaching.html'
  });
  const { window } = dom;
  // jsdom 不内置 TextEncoder/TextDecoder，用 Node 实现注入
  const nodeUtil = await import('node:util');
  if (!window.TextEncoder) window.TextEncoder = nodeUtil.TextEncoder;
  if (!window.TextDecoder) window.TextDecoder = nodeUtil.TextDecoder;
  // rAF polyfill 为微任务（贴近浏览器异步语义）
  if (!window.requestAnimationFrame) {
    window.requestAnimationFrame = (cb) => Promise.resolve().then(() => cb(window.performance.now()));
    window.cancelAnimationFrame = () => {};
  }
  // 确定性等待：app 每次渲染完会递增计数并唤醒等待者
  let renderCount = 0;
  const renderWaiters = [];
  window.__onTeachingRendered = () => {
    renderCount++;
    while (renderWaiters.length) renderWaiters.shift()();
  };
  window.__waitNextRender = () => new Promise((resolve) => renderWaiters.push(resolve));
  window.__renderCount = () => renderCount;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message)));
  window.eval(teachingJs);
  window.eval(appJs);
  await flush();
  return { dom, window, errors };
}

function click(window, testid) {
  const el = window.document.querySelector(`[data-testid="${testid}"]`);
  if (!el) throw new Error('找不到控件 ' + testid);
  el.dispatchEvent(new window.Event('click', { bubbles: true }));
}

async function sync(window) {
  // 记录渲染计数，排空微任务让 rAF 回调执行；若期间发生渲染则等其完成，否则只兜底一拍
  const before = window.__renderCount();
  await Promise.resolve();
  await Promise.resolve();
  if (window.__renderCount() === before) {
    await Promise.race([
      window.__waitNextRender(),
      new Promise((r) => setTimeout(r, 30))
    ]);
  }
  await Promise.resolve();
}

try {
  const { window, errors } = await buildDom();
  const doc = window.document;
  const api = window.__teaching;

  // ---------- 0. 启动渲染 ----------
  check('window.__teaching 已暴露', !!api && typeof api.getState === 'function');
  const st0 = api.getState();
  check('母版 4 张（2 可读 / 2 打不开）', st0.images.length === 4 &&
    st0.images.filter((i) => i.readable).length === 2);
  check('母版下拉 4 项', doc.querySelectorAll('[data-testid="image-select"] option').length === 4);
  check('三组卡片渲染', doc.querySelectorAll('[data-testid="group-card"]').length === 3);
  check('母版列表渲染 4 项', doc.querySelectorAll('[data-testid="master-list"] .t-master-item').length === 4);
  check('初始实发全 0', Object.values(st0.deliveredCounts).every((n) => n === 0));
  check('启动无页面错误', errors.length === 0, errors.join(' | '));

  // ---------- 1. UI 按钮：打包 + 全部领取（G1 / aurora） ----------
  doc.querySelector('[data-testid="group-select"]').value = 'G1';
  doc.querySelector('[data-testid="image-select"]').value = 'img-aurora';
  click(window, 'btn-pack');
  await sync(window);
  click(window, 'btn-receive-all');
  await sync(window);
  let st = api.getState();
  const g1 = st.groups.find((g) => g.groupId === 'G1');
  check('UI 打包+领取后 G1 实发 30', g1.deliveredCount === 30, g1.deliveredCount);
  const g1Card = doc.querySelector('[data-group-id="G1"]');
  check('G1 实发数字 DOM=30', g1Card.querySelector('[data-role="delivered"]').textContent === '30');
  check('G1 槽位 30 个 delivered', g1Card.querySelectorAll('.t-slot-delivered').length === 30);
  check('事件日志已渲染', doc.querySelectorAll('[data-testid="event-log"] .t-log-item').length > 0);

  // 不可读母版 tide
  doc.querySelector('[data-testid="image-select"]').value = 'img-tide';
  click(window, 'btn-pack');
  await sync(window);
  click(window, 'btn-receive-all');
  await sync(window);
  st = api.getState();
  const g1b = st.groups.find((g) => g.groupId === 'G1');
  check('坏母版 30 份 unreadable 且不计实发', g1b.deliveredCount === 30 &&
    g1b.handouts.find((h) => h.imageId === 'img-tide').unreadable === 30);
  check('坏母版槽位渲染 30 个 unreadable', g1Card.querySelectorAll('.t-slot-unreadable').length === 30);

  // ---------- 2. 断线 / 重连按钮 ----------
  doc.querySelector('[data-testid="group-select"]').value = 'G2';
  doc.querySelector('[data-testid="image-select"]').value = 'img-aurora';
  click(window, 'btn-pack');
  await sync(window);
  // G2 手动领 12 份
  const g2handout = api.getEngine().groupState.get('G2').handouts.get('img-aurora');
  for (const it of g2handout.items.values()) {
    if (it.copyIndex < 12) api.receive('G2', 'img-aurora', it.copyIndex, true);
  }
  await sync(window);
  click(window, 'btn-offline');
  await sync(window);
  let g2 = api.getState().groups.find((g) => g.groupId === 'G2');
  check('断线按钮后 G2 offline、待补 18', g2.online === false && g2.pendingCount === 18,
    `online=${g2.online} pending=${g2.pendingCount}`);
  check('断线徽标 DOM', doc.querySelector('[data-group-id="G2"] [data-role="conn-badge"]').dataset.online === 'false');

  // G3 同期全量
  doc.querySelector('[data-testid="group-select"]').value = 'G3';
  click(window, 'btn-pack');
  await sync(window);
  click(window, 'btn-receive-all');
  await sync(window);
  check('G2 断线期间 G3 实发 30', api.getState().deliveredCounts.G3 === 30);

  // G2 重连并补缺（每次重新查询节点，避免持有重渲染前的旧引用）
  doc.querySelector('[data-testid="group-select"]').value = 'G2';
  click(window, 'btn-reconnect');
  await sync(window);
  const stillPending = api.getEngine().groupState.get('G2').handouts.get('img-aurora');
  for (const it of stillPending.items.values()) {
    if (it.status === 'pending') api.receive('G2', 'img-aurora', it.copyIndex, true);
  }
  await sync(window);
  g2 = api.getState().groups.find((g) => g.groupId === 'G2');
  check('G2 重连补齐后实发 30 待补 0', g2.deliveredCount === 30 && g2.pendingCount === 0);
  check('G2 重连次数 1', g2.reconnects === 1);

  // ---------- 3. 重置后先测“未打包被拒”（此时引擎干净，任何组都没打包） ----------
  click(window, 'btn-reset');
  await sync(window);
  check('重置后实发清零', Object.values(api.getState().deliveredCounts).every((n) => n === 0));
  doc.querySelector('[data-testid="group-select"]').value = 'G1';
  doc.querySelector('[data-testid="image-select"]').value = 'img-coral';
  let threw = false;
  try { click(window, 'btn-receive-all'); } catch (_) { threw = true; }
  await sync(window);
  check('未打包领取被拦截且页面不崩', threw === false && !!window.__teaching);
  check('状态栏提示动作被拒', doc.querySelector('[data-testid="stream-status"]').textContent.includes('被拒'));

  // ---------- 4. 完整场景 ----------
  click(window, 'btn-run-scenario');
  await sync(window);
  st = api.getState();
  check('完整场景三组各 60', JSON.stringify(st.deliveredCounts) === JSON.stringify({ G1: 60, G2: 60, G3: 60 }));
  check('完整场景确认序列 180', st.confirmed.length === 180);
  check('每组待补 60', st.groups.every((g) => g.pendingCount === 60));

  // ---------- 5. 消息流分包对账（UI 按钮驱动） ----------
  for (const mode of ['whole', 'byte', 'random']) {
    const sel = doc.querySelector('[data-testid="chunk-mode"]');
    sel.value = mode;
    sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    click(window, 'btn-stream-run');
    // 轮询直到状态稳定
    for (let i = 0; i < 100; i++) {
      const txt = doc.querySelector('[data-testid="stream-status"]').textContent;
      if (txt.includes('一致') || txt.includes('失败') || txt.includes('被拒')) break;
      await flush();
    }
    const status = doc.querySelector('[data-testid="stream-status"]').textContent;
    check(`分包[${mode}] 对账一致`, status.includes('一致') && !status.includes('不'), status);
    const report = doc.querySelector('[data-testid="stream-report"]').textContent;
    check(`分包[${mode}] 报告三组实发 60/60/60`, report.includes('60 / 60 / 60'));
  }

  // ---------- 6. P95 压测按钮 ----------
  click(window, 'btn-bench');
  for (let i = 0; i < 100; i++) {
    const txt = doc.querySelector('[data-testid="bench-result"]').textContent;
    if (txt.includes('达标') || txt.includes('未达标') || txt.includes('失败')) break;
    await flush();
  }
  const benchText = doc.querySelector('[data-testid="bench-result"]').textContent;
  check('UI 压测显示达标且含 P95', /P95/.test(benchText) && /达标/.test(benchText), benchText);
  const bench = await api.benchmark(200);
  check('压测 P95 <= 160ms', bench.p95Ms <= 160, `P95=${bench.p95Ms}`);
  check('压测 200 全确认', bench.confirmedLength === 200);

  check('全程无 window error', errors.length === 0, errors.join(' | '));
} catch (err) {
  check('UI 验证脚本异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' / ') : String(err));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n==== 讲义后台 UI 验证（jsdom）：${results.length - failed.length}/${results.length} 通过 ====`);
if (failed.length) {
  for (const f of failed) console.log('  - ' + f.name + (f.detail ? '  [' + f.detail + ']' : ''));
  process.exit(1);
}
