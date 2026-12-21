/**
 * 前端运行时冒烟测试（无浏览器）。
 *
 * 本机安全策略禁止启动浏览器进程（Chrome / Playwright 的 node.exe 都被拒绝），
 * 所以用一套最小 DOM/WebSocket 桩，真实 import 一次 web/app.js，
 * 驱动「设备列表渲染 → 自动选中 → 连接 → 收帧 → 点击 → 发送」，把逻辑链路跑一遍。
 *
 * 桩要足够真：id 从 index.html 真实读取，缺哪个 id 就会在 getElementById 处暴露。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(__dirname, '..', 'web');

const html = await fs.readFile(path.join(WEB, 'index.html'), 'utf8');
const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// ---------------- DOM 桩 ----------------
class StubClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  add(...c) {
    c.forEach((x) => this.set.add(x));
  }
  remove(...c) {
    c.forEach((x) => this.set.delete(x));
  }
  contains(c) {
    return this.set.has(c);
  }
  toggle(c, force) {
    if (force === undefined) return this.set.has(c) ? (this.set.delete(c), false) : (this.set.add(c), true);
    if (force) this.set.add(c);
    else this.set.delete(c);
    return force;
  }
}

class StubElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.className = '';
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.classList = new StubClassList(this);
    this.style = {};
    this.value = '';
    this.checked = false;
    this.textContent = '';
    this._innerHTML = '';
    this.parentNode = null;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientWidth = 900;
    this.clientHeight = 600;
    this.width = 0;
    this.height = 0;
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = v;
    this.children = [];
  }

  get childElementCount() {
    return this.children.length;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    nodes.forEach((n) => this.appendChild(n));
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    return child;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatch(type, ev = {}) {
    for (const fn of this.listeners.get(type) || []) fn(this.#wrapEvent(ev));
  }
  #wrapEvent(ev) {
    const target = ev.target || this;
    return {
      type: ev.type,
      clientX: ev.clientX ?? 0,
      clientY: ev.clientY ?? 0,
      button: ev.button ?? 0,
      pointerId: ev.pointerId ?? 1,
      deltaY: ev.deltaY ?? 0,
      ctrlKey: false,
      metaKey: false,
      key: ev.key,
      target,
      preventDefault() {},
      stopPropagation() {},
      closest(sel) {
        // 只支持 button[data-key] 与 .toolbar
        const m = sel.match(/^button\[data-key\]$/);
        if (m && target.tagName === 'BUTTON' && target.dataset.key) return target;
        return null;
      },
    };
  }

  querySelector(sel) {
    return querySelectorAll(this, sel)[0] || null;
  }
  querySelectorAll(sel) {
    return querySelectorAll(this, sel);
  }

  setPointerCapture() {}
  releasePointerCapture() {}
  closest(sel) {
    const match = (node) => {
      if (!node) return false;
      if (/^button\[data-key\]$/.test(sel)) return node.tagName === 'BUTTON' && !!node.dataset.key;
      if (sel.startsWith('.')) return (node.className || '').split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return node.id === sel.slice(1);
      return node.tagName === sel.toUpperCase();
    };
    let node = this;
    while (node) {
      if (match(node)) return node;
      node = node.parentNode;
    }
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 720, height: 405, right: 720, bottom: 405 };
  }
  getContext() {
    return {
      drawImage() {},
      clearRect() {},
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {},
      stroke() {},
      save() {},
      restore() {},
      lineWidth: 1,
      strokeStyle: '',
      fillStyle: '',
    };
  }
}

function querySelectorAll(root, sel) {
  const out = [];
  const walk = (node) => {
    for (const c of node.children) {
      if (sel.startsWith('.') && c.className && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c);
      else if (sel.startsWith('#') && c.id === sel.slice(1)) out.push(c);
      else if (sel.startsWith('button[data-key]') && c.tagName === 'BUTTON' && c.dataset.key) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

const registry = new Map();
for (const id of htmlIds) registry.set(id, new StubElement('div', id));

// 特殊元素：canvas 需要 getContext / 宽高
const canvas = registry.get('screen');
canvas.tagName = 'CANVAS';

// 下拉框默认值按 index.html 里 selected 的 option 设置
const widthSelect = registry.get('widthSelect');
const fpsSelect = registry.get('fpsSelect');
widthSelect.value = '720';
fpsSelect.value = '3';
const clearAfterSend = registry.get('clearAfterSend');
clearAfterSend.checked = true;

// toolbar 元素（app.js 用 class 选择器取）
const toolbar = new StubElement('div');
toolbar.className = 'toolbar';
for (const m of html.matchAll(/data-key="([^"]+)"/g)) {
  const btn = new StubElement('button');
  btn.dataset.key = m[1];
  btn.textContent = m[1];
  toolbar.appendChild(btn);
}

// ---------------- 全局桩 ----------------
const fetchLog = [];
globalThis.fetch = async (url) => {
  fetchLog.push(String(url));
  const u = String(url);
  let body;
  if (u.includes('/api/devices/') && u.includes('/info')) {
    body = {
      ok: true,
      info: { serial: 'TESTSERIAL', model: 'Test Tablet', android: '12', sdk: '31', width: 1920, height: 1080, density: 320 },
      capabilities: { adbKeyboard: true },
    };
  } else if (u.includes('/api/devices')) {
    body = {
      ok: true,
      devices: [
        { serial: 'TESTSERIAL', state: 'device', stateHint: '就绪', online: true, model: 'Test Tablet' },
      ],
    };
  } else {
    body = { ok: false };
  }
  return { status: 200, json: async () => body };
};

class StubWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    globalThis.__ws = this;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  emit(type, ev = {}) {
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  send(data) {
    this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}
globalThis.WebSocket = StubWebSocket;

globalThis.createImageBitmap = async () => ({ width: 720, height: 405, close() {} });
globalThis.getComputedStyle = () => ({ paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' });
globalThis.location = { protocol: 'http:', host: '127.0.0.1:7788' };
globalThis.window = globalThis;
// 浏览器 API：前端用它做「切标签后重新等比适配画面」，桩里也要提供
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.addEventListener = () => {};

globalThis.document = {
  getElementById: (id) => registry.get(id) || null,
  createElement: (tag) => new StubElement(tag),
  querySelector: (sel) => (sel === '.toolbar' ? toolbar : null),
  querySelectorAll: (sel) => [],
  addEventListener: () => {},
};

// ---------------- 运行 ----------------
await import(pathToFileURL(path.join(WEB, 'app.js')).href);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await wait(60);

check('页面初始化后拉取 /api/devices', fetchLog.some((u) => u.includes('/api/devices')), fetchLog[0] || '');
check('设备列表已渲染', registry.get('deviceList').children.length === 1, `${registry.get('deviceList').children.length} 项`);
check('设备数量角标更新', registry.get('deviceCount').textContent === '1', String(registry.get('deviceCount').textContent));

const ws = globalThis.__ws;
check('唯一在线设备自动连接', !!ws, ws ? ws.url : '没有创建 WebSocket');
check('WS 地址带 serial 与参数', !!ws && ws.url.includes('serial=TESTSERIAL') && ws.url.includes('width=720'),
  ws ? ws.url : '');

ws.open();
await wait(30);

// 模拟服务端下发：hello / meta / stats / 两帧 PNG
for (const msg of [
  { type: 'hello', serial: 'TESTSERIAL' },
  { type: 'meta', frameWidth: 720, frameHeight: 405, sourceWidth: 1920, sourceHeight: 1080 },
  { type: 'stats', fps: 3, actualFps: 2.5, captureMs: 350, encodeMs: 20, bytes: 200000, sourceWidth: 1920, sourceHeight: 1080 },
]) {
  ws.emit('message', { data: JSON.stringify(msg) });
}
ws.emit('message', { data: { fake: 'blob' } });
await wait(60);

check('首帧渲染后 canvas 显示', canvas.classList.contains('visible') && canvas.width === 720 && canvas.height === 405,
  `${canvas.width}x${canvas.height}`);
check('状态栏显示实测帧率', registry.get('status').textContent.includes('fps 实测'),
  registry.get('status').textContent.slice(0, 80));

// 点击画面中心 (720x405) → 应映射到设备坐标 (360, 202)
ws.sent.length = 0;
canvas.dispatch('pointerdown', { clientX: 360, clientY: 202, button: 0, pointerId: 1 });
canvas.dispatch('pointerup', { clientX: 360, clientY: 202, button: 0, pointerId: 1 });
await wait(30);

const tapMsg = ws.sent.find((m) => m.type === 'input' && m.payload?.action === 'tap');
check('点击画面下发 tap', !!tapMsg, tapMsg ? JSON.stringify(tapMsg.payload) : '没有下发');
// 画布 720×405（帧），设备 mock 是 1920×1080：点击画面中心应换算成设备中心 960,540
check(
  '帧坐标已换算成设备坐标（中心 → 960,540）',
  !!tapMsg && Math.abs(tapMsg.payload.x - 960) <= 2 && Math.abs(tapMsg.payload.y - 540) <= 2,
  tapMsg ? `${tapMsg.payload.x},${tapMsg.payload.y}（期望约 960,540）` : '',
);

// 快速划过 → swipe（一次成型）
ws.sent.length = 0;
canvas.dispatch('pointerdown', { clientX: 100, clientY: 300, button: 0, pointerId: 1 });
canvas.dispatch('pointermove', { clientX: 100, clientY: 300 });
canvas.dispatch('pointermove', { clientX: 100, clientY: 100 });
canvas.dispatch('pointerup', { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
await wait(30);
const swipeMsg = ws.sent.find((m) => m.type === 'input' && m.payload?.action === 'swipe');
check('快速划过下发 swipe', !!swipeMsg, swipeMsg ? JSON.stringify(swipeMsg.payload) : '没有下发');

// 慢速拖拽 → 实时 touch 流（DOWN / MOVE… / UP）
ws.sent.length = 0;
canvas.dispatch('pointerdown', { clientX: 200, clientY: 300, button: 0, pointerId: 1 });
await wait(160); // 停住超过 DRAG_SLOW_MS
canvas.dispatch('pointermove', { clientX: 204, clientY: 292 });
await wait(40);
canvas.dispatch('pointermove', { clientX: 210, clientY: 260 });
await wait(40);
canvas.dispatch('pointermove', { clientX: 216, clientY: 220 });
await wait(40);
canvas.dispatch('pointerup', { clientX: 220, clientY: 200, button: 0, pointerId: 1 });
await wait(60);

const touchMsgs = ws.sent.filter((m) => m.type === 'input' && m.payload?.action === 'touch').map((m) => m.payload);
const phases = touchMsgs.map((t) => t.phase);
check('慢速拖拽走实时 touch 流', touchMsgs.length >= 3, `${touchMsgs.length} 条: ${phases.join('→')}`);
check('touch 流以 down 开始、up 结束', phases[0] === 'down' && phases[phases.length - 1] === 'up', phases.join('→'));
check('touch 流包含 move', phases.includes('move'), phases.join('→'));
check(
  '拖拽过程中没有额外发 swipe',
  !ws.sent.some((m) => m.type === 'input' && m.payload?.action === 'swipe'),
);

// 长按 → longPress
ws.sent.length = 0;
canvas.dispatch('pointerdown', { clientX: 300, clientY: 250, button: 0, pointerId: 1 });
await wait(820);
canvas.dispatch('pointerup', { clientX: 300, clientY: 250, button: 0, pointerId: 1 });
await wait(40);
const lpMsg = ws.sent.find((m) => m.type === 'input' && m.payload?.action === 'longPress');
check('按住不动下发 longPress', !!lpMsg, lpMsg ? JSON.stringify(lpMsg.payload) : '没有下发');

// 工具栏按键
ws.sent.length = 0;
const homeBtn = toolbar.querySelectorAll('button[data-key]').find((b) => b.dataset.key === 'home');
toolbar.dispatch('click', { target: homeBtn });
await wait(20);
check('工具栏按键下发', ws.sent.some((m) => m.type === 'input' && m.payload?.name === 'home'));

// 文本输入
ws.sent.length = 0;
registry.get('textInput').value = 'hello';
registry.get('sendTextBtn').dispatch('click', {});
await wait(20);
check('文本发送下发', ws.sent.some((m) => m.type === 'input' && m.payload?.action === 'text' && m.payload.text === 'hello'));

// 清晰度切换
ws.sent.length = 0;
fpsSelect.value = '5';
fpsSelect.dispatch('change', {});
await wait(20);
check('帧率切换下发 config', ws.sent.some((m) => m.type === 'config' && m.payload === undefined && m.fps === 5));

// 日志分流：操作日志 vs 应用日志
const textOf = (node) =>
  node.children
    .map((c) => c.children.map((x) => x.textContent || '').join(''))
    .join('\n');

const opsText = textOf(registry.get('logOps'));
const appText = textOf(registry.get('logApp'));

check('操作日志有内容', registry.get('logOps').children.length > 0, `${registry.get('logOps').children.length} 行`);
check('应用日志有内容', registry.get('logApp').children.length > 0, `${registry.get('logApp').children.length} 行`);
check('点击/拖拽/按键进了操作日志', /点击|拖拽|按键|长按/.test(opsText));
check('连接/解码器类进应用日志', /已连接|解码器|握手|WebCodecs/.test(appText));
check(
  '两类日志不串台',
  !/已连接|服务端握手|视频解码器/.test(opsText) && !/点击 \(|开始拖拽|按键 (home|back)/.test(appText),
  `ops 含连接类=${/已连接/.test(opsText)} app 含点击=${/点击 \(/.test(appText)}`,
);

// 来源标签：网页端操作带「网页端」，设备端事件带「设备端」
const opsPane = registry.get('logOps');
const srcBadges = opsPane.children.flatMap((line) => line.children.filter((c) => (c.className || '').includes('src')));
const srcClasses = [...new Set(srcBadges.map((b) => (b.className.match(/src\s+(\w+)/) || [])[1]))];
check('操作日志带来源标签', srcBadges.length > 0, `${srcBadges.length} 个标签`);
check(
  '网页端操作标记为网页端',
  srcBadges.some((b) => b.className.includes('web') && b.textContent === '网页端'),
  srcClasses.join(','),
);

// 模拟服务端推送一条设备端事件，应进操作日志并标「设备端」
const beforeOps = opsPane.children.length;
ws.emit('message', {
  data: JSON.stringify({
    type: 'device-event',
    source: 'device',
    kind: 'touch',
    action: 'tap',
    x: 1200,
    y: 700,
  }),
});
await wait(60);
const afterOps = opsPane.children.length;
check('设备端事件并入操作日志', afterOps > beforeOps, `${beforeOps} → ${afterOps} 行`);
const lastLine = opsPane.children[opsPane.children.length - 1];
const lastSrc = lastLine?.children.find((c) => (c.className || '').includes('src'));
check(
  '设备端事件标为设备端',
  !!lastSrc && lastSrc.className.includes('device') && lastSrc.textContent === '设备端',
  lastSrc ? `${lastSrc.className} / ${lastSrc.textContent}` : '没有来源标签',
);
check(
  '设备端事件内容含坐标',
  (lastLine?.children.map((c) => c.textContent).join('') || '').includes('点击 (1200, 700)'),
  lastLine?.children.map((c) => c.textContent).join(' ') || '',
);

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
