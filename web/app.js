/**
 * 前端：设备列表 + 实时画面 + 操作注入。
 * 零依赖，纯 DOM + Canvas。
 */

import { scanNalTypes, splitAnnexb, buildAvcC, annexbToAvcc } from './codec.js';

const $ = (id) => document.getElementById(id);

const el = {
  adbDot: $('adbDot'),
  badges: $('badges'),
  refreshBtn: $('refreshBtn'),
  deviceList: $('deviceList'),
  deviceCount: $('deviceCount'),
  screenWrap: $('screenWrap'),
  canvas: $('screen'),
  overlay: $('overlay'),
  placeholder: $('placeholder'),
  status: $('status'),
  widthSelect: $('widthSelect'),
  fpsSelect: $('fpsSelect'),
  modeSelect: $('modeSelect'),
  keyPassthrough: $('keyPassthrough'),
  textInput: $('textInput'),
  sendTextBtn: $('sendTextBtn'),
  clearAfterSend: $('clearAfterSend'),
  logOps: $('logOps'),
  logApp: $('logApp'),
  opsCount: $('opsCount'),
  appCount: $('appCount'),
  treeCount: $('treeCount'),
  treePane: $('treePane'),
  treeList: $('treeList'),
  treeFilter: $('treeFilter'),
  treeMeta: $('treeMeta'),
  treeRefresh: $('treeRefresh'),
  treeOnlyClickable: $('treeOnlyClickable'),
  treeShowBoxes: $('treeShowBoxes'),
  treeExpandAll: $('treeExpandAll'),
  treeHint: $('treeHint'),
  treeCoord: $('treeCoord'),
  treeDetail: $('treeDetail'),
  inspectOnTap: $('inspectOnTap'),
  inspectToggle: $('inspectToggle'),
  inspector: $('inspector'),
  inspectorBody: $('inspectorBody'),
  inspectorTitle: $('inspectorTitle'),
  inspectorCopy: $('inspectorCopy'),
  inspectorClose: $('inspectorClose'),
  clearLogs: $('clearLogs'),
  toolbar: document.querySelector('.toolbar'),
};

const state = {
  devices: [],
  selected: null,
  ws: null,
  connected: false,
  mode: 'video',
  video: null, // VideoPlayer 实例
  videoInfo: null,
  videoFrames: 0,
  videoFpsAt: 0,
  videoFps: 0,
  // 控件树：折叠状态、当前选中节点
  collapsed: new Set(),
  selectedNode: null,
  selectedKey: null,
  frames: 0,
  lastFrameAt: 0,
  frameWidth: 0,
  frameHeight: 0,
  deviceW: 0,
  deviceH: 0,
  sourceWidth: 0,
  sourceHeight: 0,
  stats: null,
  reconnectTimer: null,
  manualClose: false,
};

const ctx = el.canvas.getContext('2d', { alpha: false });
// 手势反馈画在独立浮层上，不污染画面（画面静止时也不会留痕）
const overlayCtx = el.overlay ? el.overlay.getContext('2d') : null;

function syncOverlaySize() {
  if (!el.overlay) return;
  const w = el.canvas.width;
  const h = el.canvas.height;
  if (!w || !h) return;
  if (el.overlay.width !== w || el.overlay.height !== h) {
    el.overlay.width = w;
    el.overlay.height = h;
  }
}

/**
 * 按帧的宽高比把画布缩放到容器内（等比，绝不拉伸）。
 *
 * 不用 CSS 的 max-width/max-height：canvas 放在 flex 容器里会被
 * align-items: stretch 拉变形（手机竖屏画面被压扁就是这么来的）。
 * 这里显式算显示尺寸，浮层 absolute inset:0 自动跟随。
 */
function fitCanvas() {
  const c = el.canvas;
  const fw = c.width;
  const fh = c.height;
  if (!fw || !fh) return;

  const wrap = el.screenWrap || c.parentElement?.parentElement;
  if (!wrap) return;
  const cs = getComputedStyle(wrap);
  const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  const availW = Math.max(80, wrap.clientWidth - padX);
  const availH = Math.max(80, wrap.clientHeight - padY);

  const scale = Math.min(availW / fw, availH / fh);
  const dispW = Math.max(1, Math.floor(fw * scale));
  const dispH = Math.max(1, Math.floor(fh * scale));

  c.style.width = `${dispW}px`;
  c.style.height = `${dispH}px`;
  if (el.overlay) {
    el.overlay.style.width = `${dispW}px`;
    el.overlay.style.height = `${dispH}px`;
  }
}

// 容器尺寸变化（窗口缩放 / 侧栏折叠）时重新适配
if (typeof ResizeObserver === 'function' && el.screenWrap) {
  new ResizeObserver(() => fitCanvas()).observe(el.screenWrap);
}
window.addEventListener('resize', () => fitCanvas());

// 解码队列积压超过这个数就先丢弃、等下一个关键帧（阈值太小容易频繁重同步）
const MAX_DECODE_QUEUE = 6;

// ---------------- 日志（操作日志 / 应用日志） ----------------
// channel: 'ops' = 用户操作（点击、拖拽、按键、切清晰度…）
//          'app' = 应用自身状态（连接、解码器、错误、设备刷新…）
const LOG_MAX = 300;
const logState = { active: 'ops', unread: { ops: 0, app: 0, tree: 0 } };

function logPane(channel) {
  return channel === 'ops' ? el.logOps : el.logApp;
}

function renderLogCounts() {
  const map = { ops: el.opsCount, app: el.appCount, tree: el.treeCount };
  for (const ch of ['ops', 'app', 'tree']) {
    const badge = map[ch];
    if (!badge) continue;
    const n = logState.unread[ch] || 0;
    badge.hidden = n <= 0;
    badge.textContent = n > 99 ? '99+' : String(n);
  }
}

function switchLog(channel) {
  logState.active = channel;
  logState.unread[channel] = 0;
  for (const btn of document.querySelectorAll('.log-tab')) {
    btn.classList.toggle('active', btn.dataset.log === channel);
  }
  el.logOps.classList.toggle('hidden', channel !== 'ops');
  el.logApp.classList.toggle('hidden', channel !== 'app');
  el.treePane?.classList.toggle('hidden', channel !== 'tree');
  renderLogCounts();
  // 切标签会改变右侧面板内容宽度/高度，画面要重新等比适配（否则会出现横向滚动条、画面被裁）
  requestAnimationFrame(() => fitCanvas());
  // 「点击看属性」开关和浮层属性卡只在控件树标签下可用
  if (el.inspectToggle) el.inspectToggle.style.display = channel === 'tree' ? '' : 'none';
  if (channel === 'tree') {
    ensureTreeSubscribed();
    redrawOverlay();
    return;
  }
  // 离开控件树：收起浮层卡、清掉选中高亮，恢复纯画面
  el.inspector?.classList.add('hidden');
  lastInspected = null;
  state.selectedNode = null;
  state.selectedKey = null;
  if (el.treeDetail) el.treeDetail.classList.add('hidden');
  if (overlayCtx) overlayCtx.clearRect(0, 0, el.overlay.width, el.overlay.height);
  const pane = logPane(channel);
  if (pane) pane.scrollTop = pane.scrollHeight;
}

function log(msg, kind = 'info', channel = 'app', source = 'web') {
  const pane = logPane(channel);
  if (!pane) return;

  const line = document.createElement('div');
  line.className = 'line';

  const time = document.createElement('span');
  time.className = 't';
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });

  // 来源标签：网页端 / 设备端（只给操作日志加，应用日志都是本机的）
  if (channel === 'ops') {
    const src = document.createElement('span');
    src.className = `src ${source === 'device' ? 'device' : 'web'}`;
    src.textContent = source === 'device' ? '设备端' : '网页端';
    line.append(time, src);
  } else {
    line.append(time);
  }

  const body = document.createElement('span');
  body.className = kind;
  body.textContent = msg;
  line.append(body);

  pane.appendChild(line);
  while (pane.childElementCount > LOG_MAX) pane.removeChild(pane.firstChild);

  if (logState.active === channel) {
    pane.scrollTop = pane.scrollHeight;
  } else {
    logState.unread[channel] += 1;
    renderLogCounts();
  }
}

/** 网页端发起的操作 */
function logOp(msg, kind = 'info') {
  log(msg, kind, 'ops', 'web');
}

/** 设备端（物理触摸）发生的事件 */
function logDevice(msg, kind = 'info') {
  log(msg, kind, 'ops', 'device');
}

// ---------------- 状态栏 ----------------
function renderStatus(extra) {
  const parts = [];
  if (state.selected) parts.push(`设备 ${state.selected}`);

  if (state.mode === 'video') {
    parts.push('视频模式');
    if (state.videoInfo) {
      parts.push(`${state.videoInfo.codec} ${state.videoInfo.width}×${state.videoInfo.height}`);
    }
    if (state.videoFps) parts.push(`${state.videoFps} fps 解码`);
    if (state.videoFrames) parts.push(`已解码 ${state.videoFrames} 帧`);
  } else {
    parts.push('截图模式');
    if (state.frameWidth) {
      parts.push(`画面 ${state.frameWidth}×${state.frameHeight}`);
      if (state.sourceWidth) parts.push(`源 ${state.sourceWidth}×${state.sourceHeight}`);
    }
    if (state.stats) {
      parts.push(
        `目标 ${state.stats.fps} fps`,
        `${state.stats.actualFps || 0} fps 实测`,
        `抓帧 ${state.stats.captureMs}ms`,
        `编码 ${state.stats.encodeMs}ms`,
        `${(state.stats.bytes / 1024).toFixed(0)} KB/帧`,
      );
    }
    if (state.frames) parts.push(`已收 ${state.frames} 帧`);
  }

  if (extra) parts.push(extra);
  el.status.textContent = parts.join('  |  ') || '等待连接…';
}

function renderBadges(info) {
  el.badges.innerHTML = '';
  if (!info) return;
  const items = [
    ['机型', info.model],
    ['Android', info.android + (info.sdk ? ` (API ${info.sdk})` : '')],
    ['分辨率', info.width && info.height ? `${info.width}×${info.height}` : '—'],
    ['DPI', info.density ? String(info.density) : '—'],
  ];
  for (const [k, v] of items) {
    if (!v) continue;
    const b = document.createElement('span');
    b.className = 'badge';
    const label = document.createElement('span');
    label.textContent = `${k} `;
    const value = document.createElement('b');
    value.textContent = v;
    b.append(label, value);
    el.badges.appendChild(b);
  }
}

let statusTimer = null;
let lastStatusPaint = 0;
/** 视频帧可能到 60/120fps，状态栏不需要跟着每帧改 DOM，限到 4Hz */
function scheduleStatus() {
  if (statusTimer) return;
  const wait = Math.max(0, 250 - (performance.now() - lastStatusPaint));
  statusTimer = setTimeout(() => {
    statusTimer = null;
    lastStatusPaint = performance.now();
    renderStatus();
  }, wait);
}

// ---------------- 设备列表 ----------------
function stateClass(d) {
  if (d.state === 'device') return 'device';
  if (d.state === 'offline' || d.state === 'unauthorized') return d.state;
  return 'other';
}

function renderDevices() {
  el.deviceList.innerHTML = '';
  el.deviceCount.textContent = String(state.devices.length);

  if (!state.devices.length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = '没有检测到设备';
    el.deviceList.appendChild(li);
    return;
  }

  for (const d of state.devices) {
    const li = document.createElement('li');
    li.className = 'device' + (d.serial === state.selected ? ' active' : '');
    li.dataset.serial = d.serial;

    const name = document.createElement('div');
    name.className = 'name';
    const title = document.createElement('span');
    title.textContent = d.model || d.serial;
    const st = document.createElement('span');
    st.className = `state ${stateClass(d)}`;
    st.textContent = d.stateHint || d.state;
    name.append(title, st);

    const serial = document.createElement('div');
    serial.className = 'serial';
    serial.textContent = d.serial;

    li.append(name, serial);
    li.addEventListener('click', () => selectDevice(d.serial));
    el.deviceList.appendChild(li);
  }
}

async function refreshDevices({ silent = false } = {}) {
  try {
    const res = await fetch('/api/devices');
    const data = await res.json();

    if (!data.ok) {
      el.adbDot.className = 'dot off';
      if (!silent) log(`读取设备失败：${data.message}`, 'err');
      return;
    }

    state.devices = data.devices;
    el.adbDot.className = 'dot ' + (state.devices.some((d) => d.online) ? 'on' : '');
    renderDevices();

    const online = state.devices.filter((d) => d.online);

    // 当前选中设备掉线 → 断开
    if (state.selected) {
      const cur = state.devices.find((d) => d.serial === state.selected);
      if (!cur || !cur.online) {
        if (!silent) log(`设备 ${state.selected} 已不可用`, 'warn');
        disconnect();
      }
    }

    // 只有一个在线设备时自动选中，开箱即用
    if (!state.selected && online.length === 1) {
      selectDevice(online[0].serial);
    }

    if (!silent) log(`设备刷新：${state.devices.length} 个（在线 ${online.length}）`, 'info');
  } catch (err) {
    el.adbDot.className = 'dot off';
    if (!silent) log(`请求 /api/devices 失败：${err.message}`, 'err');
  }
}

// ---------------- 投屏连接 ----------------
function disconnect() {
  state.manualClose = true;
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* ignore */
    }
  }
  state.ws = null;
  state.connected = false;
  state.frameWidth = 0;
  state.frameHeight = 0;
  state.stats = null;
  state.selected = null;
  renderDevices();
  el.canvas.classList.remove('visible');
  el.placeholder.classList.remove('hidden');
  el.placeholder.textContent = '设备已断开，请重新连接';
  renderStatus();
}

function selectDevice(serial) {
  if (state.selected === serial && state.connected) return;
  state.manualClose = true;
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* ignore */
    }
    state.ws = null;
  }

  state.selected = serial;
  state.frames = 0;
  state.frameWidth = 0;
  state.frameHeight = 0;
  state.stats = null;
  state.videoInfo = null;
  state.videoFrames = 0;
  state.videoFps = 0;
  state.videoFpsAt = 0;
  videoPlayer.reset();
  renderDevices();
  el.badges.innerHTML = '';
  el.placeholder.textContent = '正在连接…';
  el.placeholder.classList.remove('hidden');

  logOp(`选择设备 ${serial}`);
  loadInfo(serial);
  connect(serial);
}

async function loadInfo(serial) {
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(serial)}/info`);
    const data = await res.json();
    if (data.ok) {
      renderBadges(data.info);
      state.sourceWidth = data.info.width;
      state.sourceHeight = data.info.height;
      // 设备真实分辨率（wm size）：点击坐标换算必须用它，不能被视频帧尺寸覆盖
      state.deviceW = data.info.width;
      state.deviceH = data.info.height;
      log(`设备分辨率 ${state.deviceW}×${state.deviceH}，画面帧 ${el.canvas.width || '?'}×${el.canvas.height || '?'}（点击坐标按此换算）`);
      renderStatus();
      if (!data.capabilities.adbKeyboard) {
        log('设备未安装 ADBKeyboard：只能发送 ASCII 文本', 'warn');
      }
    }
  } catch (err) {
    log(`读取设备信息失败：${err.message}`, 'err');
  }
}

function connect(serial) {
  const mode = state.mode === 'video' ? 'video' : 'frames';
  const width = Number(el.widthSelect.value) || 720;
  const fps = Number(el.fpsSelect.value) || (mode === 'video' ? 60 : 8);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url =
    `${proto}://${location.host}/ws?serial=${encodeURIComponent(serial)}` +
    `&mode=${mode}&width=${width}&fps=${fps}`;

  videoPlayer.reset();
  state.videoInfo = null;
  state.videoFrames = 0;
  state.videoFps = 0;
  state.videoFpsAt = 0;

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    log(`创建 WebSocket 失败：${err.message}`, 'err');
    return;
  }
  ws.binaryType = 'blob';
  state.ws = ws;
  state.manualClose = false;

  ws.addEventListener('open', () => {
    state.connected = true;
    log(`已连接 ${serial}（${mode === 'video' ? '视频' : '截图'} ${width}px / ${fps}fps）`, 'ok');
    renderStatus('已连接');
    // 新连接要重新订阅控件树
    uiTree.subscribed = false;
    if (logState.active === 'tree') ensureTreeSubscribed();
    if (probe.active) setTimeout(runProbe, 4000);
  });

  ws.__mode = mode;
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      if (state.ws !== ws) return;
      handleControlMessage(ev.data);
      return;
    }
    // 旧连接的残留数据一律丢弃，避免视频包被当成图片解码（反之亦然）
    if (state.ws !== ws) return;
    if (ws.__mode === 'video') {
      ev.data
        .arrayBuffer()
        .then((buf) => {
          if (state.ws === ws) videoPlayer.push(buf);
        })
        .catch(() => {});
      return;
    }
    enqueueFrame(ev.data);
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws) return; // 已被新连接取代，忽略旧 socket 的关闭事件
    state.connected = false;
    renderStatus('连接断开');
    if (!state.manualClose && state.selected === serial) {
      log('连接断开，1.5 秒后重连', 'warn');
      state.reconnectTimer = setTimeout(() => {
        if (state.selected === serial) connect(serial);
      }, 1500);
    }
  });

  ws.addEventListener('error', () => {
    log('WebSocket 出错', 'err');
  });
}

/**
 * 设备端事件（有人在手机/车机屏幕上直接操作）。
 * 来自服务端的 getevent 监听，和网页端操作一起进「操作日志」，用标签区分来源。
 */
function handleDeviceEvent(msg) {
  if (msg.kind === 'ready') {
    log(`设备端事件监听已就绪（${msg.device || '触摸设备'}，范围 ${msg.range || '未知'}）`, 'ok');
    return;
  }
  if (msg.kind === 'unavailable') {
    log(`设备端事件不可用：${msg.reason || '未知原因'}`, 'warn');
    return;
  }
  if (msg.kind === 'error') {
    log(`设备端事件监听出错：${msg.message}`, 'err');
    return;
  }
  if (msg.kind !== 'touch') return;

  const { action, x, y, x2, y2, duration, distance } = msg;
  if (action === 'tap') {
    logDevice(`点击 (${x}, ${y})`);
  } else if (action === 'longPress') {
    logDevice(`长按 (${x}, ${y}) ${duration}ms`);
  } else if (action === 'swipe') {
    logDevice(`滑动 (${x}, ${y}) → (${x2}, ${y2}) ${duration}ms（${distance}px）`);
  } else {
    logDevice(`${action} (${x}, ${y})`);
  }

  // 在画面上标一下设备端触摸的位置（设备坐标 → 画布坐标）
  showDeviceTouchMarker(x, y, x2 ?? x, y2 ?? y);
}

/** 设备端事件对应的坐标是设备像素，画布是下采样后的帧，需要换算回画布坐标 */
let deviceMarkerTimer = null;
function showDeviceTouchMarker(fromDevX, fromDevY, toDevX, toDevY) {
  if (!overlayCtx || !el.canvas.width) return;
  syncOverlaySize();
  const dev = deviceSizeForFrame(el.canvas.width, el.canvas.height);
  if (!dev) return;
  const sx = (fromDevX / dev.w) * el.canvas.width;
  const sy = (fromDevY / dev.h) * el.canvas.height;
  const ex = (toDevX / dev.w) * el.canvas.width;
  const ey = (toDevY / dev.h) * el.canvas.height;

  const w = el.overlay.width;
  const lineW = Math.max(3, Math.round(w / 240));
  const r = lineW * 5;

  overlayCtx.clearRect(0, 0, el.overlay.width, el.overlay.height);
  overlayCtx.lineWidth = lineW;
  overlayCtx.strokeStyle = 'rgba(249,115,22,0.95)'; // 橙色 = 设备端
  overlayCtx.fillStyle = 'rgba(249,115,22,0.2)';
  overlayCtx.beginPath();
  overlayCtx.arc(sx, sy, r, 0, Math.PI * 2);
  overlayCtx.fill();
  overlayCtx.stroke();
  if (Math.hypot(ex - sx, ey - sy) > 6) {
    overlayCtx.beginPath();
    overlayCtx.moveTo(sx, sy);
    overlayCtx.lineTo(ex, ey);
    overlayCtx.stroke();
  }

  clearTimeout(deviceMarkerTimer);
  deviceMarkerTimer = setTimeout(() => {
    if (!gesture.dragging) fadeGestureOverlay();
  }, 400);
}

function handleControlMessage(raw) {  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  switch (msg.type) {
    case 'meta':
      state.sourceWidth = msg.sourceWidth;
      state.sourceHeight = msg.sourceHeight;
      renderStatus();
      break;
    case 'stats':
      state.stats = msg;
      renderStatus();
      break;
    case 'error':
      log(`服务端：${msg.kind} ${msg.message}`, 'err');
      break;
    case 'input-error':
      log(`操作失败：${msg.kind} ${msg.message}`, 'err');
      break;
    case 'input-ack':
      break;
    case 'video-config': {
      state.videoInfo = { codec: msg.codec, width: msg.width, height: msg.height, deviceName: msg.deviceName };
      // 坐标换算用的设备分辨率：优先用 video-config 里的（不必再额外请求）
      if (msg.deviceWidth && msg.deviceHeight) {
        state.deviceW = msg.deviceWidth;
        state.deviceH = msg.deviceHeight;
        log(`坐标换算：设备 ${state.deviceW}×${state.deviceH}，画面帧 ${msg.width}×${msg.height}`);
      }
      // 记录这条流的代号：之后收到的旧流包会被丢掉
      videoPlayer.streamId = msg.streamId || 0;
      videoPlayer.staleStreamDropped = 0;
      if (!state.mode) state.mode = 'video';
      if (!VideoPlayer.supported()) {
        log('浏览器不支持 WebCodecs，自动切到截图模式', 'warn');
        el.modeSelect.value = 'frames';
        state.mode = 'frames';
        if (state.selected) selectDevice(state.selected);
        break;
      }
      // configure 内部会用 msg.paramsB64 组 avcC，不再依赖帧内参数集
      if (!videoPlayer.configure(msg)) {
        log('视频解码器配置失败，切回截图模式', 'warn');
        el.modeSelect.value = 'frames';
        state.mode = 'frames';
        if (state.selected) selectDevice(state.selected);
        break;
      }
      state.sourceWidth = msg.width;
      state.sourceHeight = msg.height;
      renderStatus();
      break;
    }
    case 'video-error':
      log(`视频通道错误：${msg.message}`, 'err');
      break;
    case 'prefill':
      // 服务端补发 GOP 期间不做队列背压（补发本来就是一次性突发）
      videoPlayer.prefilling = !!msg.active;
      if (msg.active) {
        videoPlayer.needKey = false;
        videoPlayer.needKeySince = 0;
      }
      break;
    case 'device-event':
      handleDeviceEvent(msg);
      break;
    case 'ui-tree':
      handleUiTree(msg);
      break;
    case 'hello':
      log(`服务端握手：${msg.serial}（${msg.mode || 'frames'}）`, 'info');
      break;
    default:
      break;
  }
}

// ---------------- 视频解码（WebCodecs） ----------------
/**
 * scrcpy 服务端下发的是 annexb 裸流（每包一个访问单元）。
 * 二进制帧格式：pts(8B, 微秒) + flags(1B, bit0=关键帧) + H.264 数据。
 */
class VideoPlayer {
  constructor(canvas, ctx) {
    this.canvas = canvas;
    this.ctx = ctx;
    this.decoder = null;
    this.codecUsed = '';
    this.lastTs = 0;
    this.dropped = 0;
    // 「包到达 → 解码出帧」的延迟采样，用于定位解码端是不是瓶颈
    this.arrivals = [];
    this.lagSamples = [];
  }

  static supported() {
    return typeof window.VideoDecoder === 'function';
  }

  reset() {
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        /* ignore */
      }
    }
    this.decoder = null;
    this.lastTs = 0;
    this.localTs = 0;
    this.decodeErrors = 0;
    this.dropped = 0;
    this.pendingParamSets = [];
    this.skippedUntilKey = 0;
    this.needKey = false;
    this.arrivals = [];
    this.lagSamples = [];
  }

  /**
   * 自愈看门狗：卡在「等关键帧」超过 4 秒就重建解码器。
   * 必须是定时器驱动——静止画面下设备不再产出新帧（也就没有新关键帧），
   * 帧驱动的自愈永远不会被触发，画面就永久黑着。
   */
  startNeedKeyWatchdog() {
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (state.mode !== 'video') return;
      if (!this.needKey) {
        // 只在「真的不需要重同步」时清计时器；这里不能用 needKey 的瞬时值反复清零，
        // 否则看门狗永远等不到 4 秒（曾导致永久卡住）
        if (this.seenKey) this.needKeySince = 0;
        return;
      }
      if (!this.needKeySince) {
        this.needKeySince = Date.now();
        return;
      }
      if (Date.now() - this.needKeySince < 4000) return;

      this.needKeySince = 0;
      this.needKey = false;
      this.needKeyHardResets = (this.needKeyHardResets || 0) + 1;
      log('等待关键帧超时，重建解码器并重新同步', 'warn');
      const keepParams = this.pendingParamSets ? [...this.pendingParamSets] : [];
      const info = state.videoInfo || {};
      this.configure({ codec: this.lastConfig?.codec || info.codec, width: info.width, height: info.height });
      if (keepParams.length) this.pendingParamSets = keepParams;
      // 重置没解决的话，最后一步降级到截图模式（保证用户还能看到画面）
      if (this.needKeyHardResets >= 3) {
        log('多次重建解码器仍无画面，降级为兼容（截图）模式', 'err');
        clearInterval(this.watchdog);
        el.modeSelect.value = 'frames';
        state.mode = 'frames';
        if (state.selected) selectDevice(state.selected);
      }
    }, 1000);
  }

  /**
   * 用 avcC description + AVCC 分帧配置解码器。
   *
   * 为什么不用 annexb：annexb 依赖「关键帧里自带 SPS/PPS」，
   * 而 scrcpy 只在流开始时发一次参数集，任何一次重同步/重连错开时序，
   * 关键帧就缺参数集，解码器会静默不出图（黑屏/花屏）。
   * AVCC + description 把参数集固化在配置里，就彻底没有这个依赖。
   */
  configure({ codec, width, height, paramsB64 }) {
    this.reset();

    // 从 paramsB64 里取出 SPS/PPS，组 avcC
    let description = null;
    try {
      if (paramsB64) {
        const bin = atob(paramsB64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const nals = splitAnnexb(bytes);
        const sps = nals.find((n) => (n[0] & 0x1f) === 7);
        const pps = nals.find((n) => (n[0] & 0x1f) === 8);
        if (sps && pps) {
          description = buildAvcC(sps, pps);
          this.spsBytes = sps;
        }
      }
    } catch {
      description = null;
    }

    const candidates = [codec, 'avc1.640028', 'avc1.4D401F', 'avc1.42E01E'].filter(Boolean);
    let lastError = null;

    for (const c of candidates) {
      try {
        const decoder = new VideoDecoder({
          output: (frame) => this.#draw(frame),
          error: (e) => this.#onError(e),
        });
        // 有 description 就用 AVCC（format 'avc'），没有就只能退回 annexb 裸流
        this.lastConfig = description
          ? { codec: c, description, avc: { format: 'avc' }, optimizeForLatency: true }
          : { codec: c, avc: { format: 'annexb' }, optimizeForLatency: true };
        decoder.configure(this.lastConfig);
        this.useAvcc = !!description;
        this.decoder = decoder;
        this.codecUsed = c;
        this.seenKey = false;
        this.skippedUntilKey = 0;
        this.startNeedKeyWatchdog();
        log(`视频解码器就绪：${c}（${this.useAvcc ? 'AVCC' : 'annexb 裸流'}）`, 'ok');
        return true;
      } catch (err) {
        lastError = err;
      }
    }
    log(`配置视频解码器失败：${lastError?.message || '未知错误'}`, 'err');
    return false;
  }

  push(buffer) {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    const view = new DataView(buffer);
    if (view.byteLength < 22) return;

    // 帧头：[pts(8)][flags(1)][sendMs(8)][streamId(4)][annexb payload]
    const HEADER = 21;
    const sendMs = Number(view.getBigUint64(9));
    const streamId = view.getUint32(17);
    const payload = new Uint8Array(buffer, HEADER);

    // 流重启后旧包的残留：解码器已按新参数配置，再喂旧流数据必定花屏
    if (this.streamId && streamId && streamId !== this.streamId) {
      this.staleStreamDropped = (this.staleStreamDropped || 0) + 1;
      return;
    }
    this.pushCount = (this.pushCount || 0) + 1;

    const flags = view.getUint8(8);
    const isKey = (flags & 1) === 1;
    if (isKey) this.keySeenCount = (this.keySeenCount || 0) + 1;

    // 纯参数集帧：AVCC 模式下参数集已在 description 里，直接忽略
    if (flags & 2) return;

    // 时间戳：scrcpy 的 pts 是 64 位有符号，可能是 -1 或超出安全整数
    let rawTs = 0;
    try {
      rawTs = Number(view.getBigInt64(0));
    } catch {
      rawTs = 0;
    }
    let ts;
    if (Number.isFinite(rawTs) && rawTs > 0 && rawTs < 2 ** 53) ts = Math.round(rawTs);
    else ts = Math.round((this.localTs || 0) + 1000000 / 30);
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    this.localTs = ts;

    // 配置后必须先给关键帧；积压时整体重置到下一个关键帧（绝不逐帧丢）
    if (this.needKey) {
      if (!isKey) {
        this.dropped += 1;
        if (!this.needKeySince) this.needKeySince = Date.now();
        return;
      }
      this.needKey = false;
      this.needKeySince = 0;
      this.seenKey = true;
    } else if (!this.seenKey) {
      if (!isKey) {
        this.skippedUntilKey = (this.skippedUntilKey || 0) + 1;
        return;
      }
      this.seenKey = true;
    } else if (!this.prefilling && this.decoder.decodeQueueSize > MAX_DECODE_QUEUE && !isKey) {
      this.dropped += 1;
      this.needKey = true;
      this.needKeyCount = (this.needKeyCount || 0) + 1;
      try {
        this.decoder.reset();
        this.decoder.configure(this.lastConfig);
        this.seenKey = false;
      } catch {
        /* 等 onError 重建 */
      }
      return;
    }

    try {
      // AVCC 模式：annexb → 长度前缀；annexb 回退模式：原样喂
      let data = payload;
      if (this.useAvcc) {
        const conv = annexbToAvcc(payload);
        if (!conv.count) return;
        data = conv.data;
      }

      this.decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: ts,
          data,
        }),
      );
      this.arrivals.push(performance.now());
      this.sendStamps = this.sendStamps || [];
      this.sendStamps.push(sendMs);
      if (this.arrivals.length > 200) this.arrivals.shift();
      if (this.sendStamps.length > 200) this.sendStamps.shift();
    } catch (err) {
      const msg = String(err?.message || err);
      if (/key frame is required/i.test(msg)) {
        this.needKey = true;
        this.seenKey = false;
        this.keyRequiredErrors = (this.keyRequiredErrors || 0) + 1;
        if (!this.needKeySince) this.needKeySince = Date.now();
        return;
      }
      this.decodeErrors = (this.decodeErrors || 0) + 1;
      if (this.decodeErrors <= 3) log(`解码出错：${msg}`, 'err');
    }
  }

  #onError(err) {
    log(`视频解码器错误：${err?.message || err}`, 'err');
    this.decodeErrors = (this.decodeErrors || 0) + 1;

    // 出错时先把画布清掉，避免把绿屏/花屏留在界面上
    try {
      this.ctx.fillStyle = '#000';
      this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    } catch {
      /* ignore */
    }

    // 优先自愈：重建解码器，等下一个关键帧。连续失败 3 次才降级到截图模式
    if (this.decodeErrors <= 3 && state.mode === 'video') {
      log(`尝试重建解码器（第 ${this.decodeErrors} 次）`, 'warn');
      const info = state.videoInfo || {};
      this.pendingParamSets = [];
      this.seenKey = false;
      setTimeout(() => {
        if (state.mode === 'video') this.configure({ codec: this.codecUsed || info.codec, width: info.width, height: info.height });
      }, 300);
      return;
    }

    if (state.mode === 'video') {
      log('视频连续解码失败，自动切换到兼容（截图）模式', 'warn');
      el.modeSelect.value = 'frames';
      state.mode = 'frames';
      videoPlayer.reset();
      if (state.selected) selectDevice(state.selected);
    }
  }

  #draw(frame) {
    this.drawCount = (this.drawCount || 0) + 1;
    try {
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
        state.frameWidth = frame.displayWidth;
        state.frameHeight = frame.displayHeight;
        syncOverlaySize();
        fitCanvas();
      }
      this.ctx.drawImage(frame, 0, 0);
    } finally {
      frame.close();
    }

    state.videoFrames += 1;
    this.totalFrames = (this.totalFrames || 0) + 1;
    state.lastFrameAt = performance.now();

    const now = performance.now();
    if (this.arrivals.length) {
      const lag = now - this.arrivals.shift();
      this.lagSamples.push(lag);
      if (this.lagSamples.length > 120) this.lagSamples.shift();
    }
    // 这一帧是服务端什么时候发出的 → 画到屏幕上花了多久（同一台机器，时钟可比）
    if (this.sendStamps?.length) {
      this.lastDrawnSendMs = this.sendStamps.shift();
      const sendToPaint = Date.now() - this.lastDrawnSendMs;
      // 忽略补发缓存造成的超大值（那些是几秒前的旧帧），只统计真实实时帧
      if (sendToPaint >= 0 && sendToPaint < 1000) {
        this.renderLags = this.renderLags || [];
        this.renderLags.push(sendToPaint);
        if (this.renderLags.length > 120) this.renderLags.shift();
      }
    }

    if (!state.videoFpsAt) state.videoFpsAt = now;
    const dt = now - state.videoFpsAt;
    if (dt >= 1000) {
      state.videoFps = Math.round((state.videoFrames / dt) * 1000 * 10) / 10;
      state.videoFrames = 0;
      state.videoFpsAt = now;
    }

    if (!this._canvasShown) {
      this._canvasShown = true;
      el.canvas.classList.add('visible');
      el.placeholder.classList.add('hidden');
    }
    scheduleStatus();
    probeOnFrame();
  }
}

const videoPlayer = new VideoPlayer(el.canvas, ctx);

// ---------------- 帧渲染 ----------------
let pendingBlob = null;
let drawing = false;

function enqueueFrame(blob) {
  pendingBlob = blob; // 只保留最新帧，避免解码积压
  if (!drawing) drawLoop();
}

async function drawLoop() {
  drawing = true;
  while (pendingBlob) {
    const blob = pendingBlob;
    pendingBlob = null;
    try {
      const bmp = await createImageBitmap(blob);
      if (el.canvas.width !== bmp.width || el.canvas.height !== bmp.height) {
        el.canvas.width = bmp.width;
        el.canvas.height = bmp.height;
        state.frameWidth = bmp.width;
        state.frameHeight = bmp.height;
        syncOverlaySize();
        fitCanvas();
      }
      ctx.drawImage(bmp, 0, 0);
      bmp.close?.();
      state.frames++;
      state.totalFrames = (state.totalFrames || 0) + 1;
      state.lastFrameAt = performance.now();
      el.canvas.classList.add('visible');
      el.placeholder.classList.add('hidden');
    } catch (err) {
      log(`解码画面失败：${err.message}`, 'err');
    }
  }
  drawing = false;
  renderStatus();
}

// ---------------- 坐标换算 ----------------
/**
 * 屏幕坐标 → **帧坐标**（canvas 像素）。画手势反馈、算位移都用这套坐标。
 */
function toFramePoint(ev) {
  const c = el.canvas;
  const rect = c.getBoundingClientRect();
  if (!rect.width || !rect.height || !c.width || !c.height) return null;
  const x = ((ev.clientX - rect.left) / rect.width) * c.width;
  const y = ((ev.clientY - rect.top) / rect.height) * c.height;
  return {
    x: Math.max(0, Math.min(c.width - 1, x)),
    y: Math.max(0, Math.min(c.height - 1, y)),
  };
}

/**
 * **帧坐标 → 设备坐标**（下发 input 用）。
 *
 * 关键点：视频帧是下采样过的（例如 2560×1440 的车机出帧只有 1080×608），
 * 而 `input tap` 要的是设备真实像素。直接用帧坐标，点击只会落在目标的 1/2.37 处，
 * 表现就是「点了 A 却打开了 B」。
 */
function frameToDevice(fx, fy) {
  const c = el.canvas;
  if (!c.width || !c.height) return null;
  const dev = deviceSizeForFrame(c.width, c.height);
  if (!dev) return null;
  return {
    x: Math.max(0, Math.min(dev.w - 1, Math.round((fx / c.width) * dev.w))),
    y: Math.max(0, Math.min(dev.h - 1, Math.round((fy / c.height) * dev.h))),
  };
}

/**
 * 屏幕坐标 → 设备坐标（兼容旧调用）。
 * 注意：手势逻辑内部不要用它（那是帧坐标），它只用于需要直接拿设备坐标的场合。
 */
function toDevicePoint(ev) {
  const f = toFramePoint(ev);
  if (!f) return null;
  return frameToDevice(f.x, f.y);
}

/**
 * 帧是设备画面的等比缩放，所以设备尺寸按帧的宽高比决定用哪一对边。
 * （设备横屏时 screencap 出的帧是横的，而 wm size 报的是面板方向）
 */
function deviceSizeForFrame(frameW, frameH) {
  const devW = state.deviceW || 0;
  const devH = state.deviceH || 0;
  if (!devW || !devH) {
    // 还不知道设备分辨率：绝不能退回帧坐标（那会让点击落到目标的 1/2.4 处）。
    // 这里补一次请求，并跳过本次操作，让用户再点一下就好。
    if (!deviceSizeForFrame._fetching) {
      deviceSizeForFrame._fetching = true;
      log('缺少设备分辨率，正在重新获取（本次操作已忽略，请再点一次）', 'warn');
      if (state.selected) {
        loadInfo(state.selected).finally(() => {
          deviceSizeForFrame._fetching = false;
        });
      } else {
        deviceSizeForFrame._fetching = false;
      }
    }
    return null;
  }
  const frameLandscape = frameW >= frameH;
  const devLandscape = devW >= devH;
  return frameLandscape === devLandscape ? { w: devW, h: devH } : { w: devH, h: devW };
}

// ---------------- 输入下发 ----------------
let inputSeq = 0;

// ---------------- 控件树 ----------------
const uiTree = { tree: null, count: 0, updatedAt: 0, dumpMs: 0, error: null, subscribed: false };

/** 当前是否处于「浏览/查看控件」模式（控件树标签激活时） */
function browseMode() {
  return logState.active === 'tree';
}

function ensureTreeSubscribed() {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    el.treeMeta && (el.treeMeta.textContent = '未连接');
    return;
  }
  if (uiTree.subscribed) return;
  uiTree.subscribed = true;
  state.ws.send(JSON.stringify({ type: 'ui-tree-subscribe' }));
  el.treeMeta && (el.treeMeta.textContent = '订阅中…');
}

function requestTreeRefresh() {
  if (state.ws?.readyState === WebSocket.OPEN) {
    ensureTreeSubscribed();
    state.ws.send(JSON.stringify({ type: 'ui-tree-refresh' }));
  }
}

function handleUiTree(msg) {
  if (msg.error) {
    uiTree.error = msg.error;
    el.treeMeta && (el.treeMeta.textContent = `抓取失败：${msg.error.slice(0, 40)}`);
    if (logState.active !== 'tree') {
      logState.unread.tree = (logState.unread.tree || 0) + 1;
      renderLogCounts();
    }
    return;
  }
  const changed = msg.updatedAt !== uiTree.updatedAt;
  uiTree.tree = msg.tree;
  uiTree.count = msg.count || 0;
  uiTree.updatedAt = msg.updatedAt || Date.now();
  uiTree.dumpMs = msg.dumpMs || 0;
  uiTree.error = null;

  const time = new Date(uiTree.updatedAt).toLocaleTimeString('zh-CN', { hour12: false });
  el.treeMeta && (el.treeMeta.textContent = `${uiTree.count} 个节点 · 更新 ${time} · 抓取 ${uiTree.dumpMs}ms`);

  if (logState.active === 'tree') {
    renderTree();
    redrawOverlay();
  } else if (changed) {
    logState.unread.tree = (logState.unread.tree || 0) + 1;
    renderLogCounts();
  }

  // 注意：界面变化时**不要**自动收起属性卡。
  // 点击本身就会触发一次刷新，收起会把刚画好的高亮框一起清掉（踩过）。
  // 属性卡是用户主动查的，让它留着，用户按 × 或 Esc 关闭。
}

function treeRowMatches(node, q, onlyClickable) {
  if (onlyClickable && !node.k) return false;
  if (!q) return true;
  return (
    (node.t || '').toLowerCase().includes(q) ||
    (node.id || '').toLowerCase().includes(q) ||
    (node.c || '').toLowerCase().includes(q) ||
    (node.d || '').toLowerCase().includes(q)
  );
}

/** 过滤后仍要保留祖先链，否则层级会散掉 */
function filterTree(nodes, q, onlyClickable) {
  const out = [];
  for (const n of nodes) {
    const kids = n.ch ? filterTree(n.ch, q, onlyClickable) : null;
    const self = treeRowMatches(n, q, onlyClickable);
    if (self || (kids && kids.length)) {
      out.push({ ...n, ch: kids && kids.length ? kids : self ? n.ch : null });
    }
  }
  return out;
}

function renderTree() {
  const list = el.treeList;
  if (!list) return;
  const q = (el.treeFilter?.value || '').trim().toLowerCase();
  const onlyClickable = !!el.treeOnlyClickable?.checked;

  if (!uiTree.tree) {
    list.innerHTML = '<div class="tree-empty">正在抓取控件树…</div>';
    return;
  }

  let nodes = q || onlyClickable ? filterTree(uiTree.tree, q, onlyClickable) : uiTree.tree;
  if (!nodes.length) {
    list.innerHTML = '<div class="tree-empty">没有匹配的节点</div>';
    return;
  }

  const frag = document.createDocumentFragment();

  const walk = (arr, depth, prefix) => {
    arr.forEach((n, i) => {
      const key = prefix ? `${prefix}.${i}` : String(i);
      const hasKids = !!(n.ch && n.ch.length);
      const collapsed = state.collapsed.has(key);

      const row = document.createElement('div');
      row.className = 'tree-row' + (n.k ? ' clickable' : '');
      row.style.paddingLeft = `${2 + depth * 12}px`;
      if (state.selectedKey === key) row.classList.add('selected');
      row.dataset.key = key;

      const caret = document.createElement('span');
      caret.className = 'tcaret';
      caret.textContent = hasKids ? (collapsed ? '▸' : '▾') : ' ';
      if (hasKids) {
        caret.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (state.collapsed.has(key)) state.collapsed.delete(key);
          else state.collapsed.add(key);
          renderTree();
        });
      }

      const cls = document.createElement('span');
      cls.className = 'tcls';
      cls.textContent = n.short || n.c || 'View';

      const txt = document.createElement('span');
      txt.className = 'ttxt';
      txt.textContent = n.t || n.d || '';

      const id = document.createElement('span');
      id.className = 'tid';
      id.textContent = n.id ? `#${n.id.split('/').pop()}` : '';

      const box = document.createElement('span');
      box.className = 'tbox';
      box.textContent = n.b ? `${n.b[0]},${n.b[1]} ${n.b[2] - n.b[0]}\u00d7${n.b[3] - n.b[1]}` : '';

      row.title = [
        `class: ${n.c}`,
        n.t ? `text: ${n.t}` : '',
        n.d ? `desc: ${n.d}` : '',
        n.id ? `id: ${n.id}` : '',
        n.b ? `bounds: [${n.b.join(',')}]` : '',
        '点击 = 选中并查看属性（浏览模式下不会操作设备）',
      ]
        .filter(Boolean)
        .join('\n');

      row.addEventListener('click', () => selectNode(n, key));

      row.append(caret, cls, txt, id, box);
      frag.appendChild(row);

      if (hasKids && !collapsed) walk(n.ch, depth + 1, key);
    });
  };

  walk(nodes, 0, '');
  list.innerHTML = '';
  list.appendChild(frag);
}

/** 选中一个节点：高亮边框 + 属性详情 + 树里滚动到可见 */
function selectNode(node, key) {
  state.selectedNode = node;
  state.selectedKey = key || null;
  renderTree();
  renderTreeDetail(node);
  redrawOverlay();
  const row = el.treeList?.querySelector(`.tree-row[data-key="${key}"]`);
  row?.scrollIntoView({ block: 'nearest' });
}

/** 侧栏里的属性详情（uiautomatorviewer 风格），带一个显式「操作这个控件」按钮 */
function renderTreeDetail(node) {
  const box = el.treeDetail;
  if (!box) return;
  if (!node) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = '';

  const b = node.b;
  box.append(
    kv('class', node.c),
    kv('text', node.t, { hl: !!node.t }),
    kv('desc', node.d, { hl: !!node.d }),
    kv('id', node.id),
    kv('package', node.pk),
    kv('bounds', b ? `[${b[0]},${b[1]}][${b[2]},${b[3]}]` : ''),
    kv('尺寸', b ? `${b[2] - b[0]} × ${b[3] - b[1]}` : ''),
    kv('可点击', node.k ? '是' : '否'),
    kv('可滚动', node.s ? '是' : '否'),
    kv('启用', node.en === 0 ? '否' : '是'),
    kv('选中', node.chk ? '是' : '否'),
    kv('层级', String(node.depth ?? '')),
  );

  if (b) {
    const acts = document.createElement('div');
    acts.className = 'tree-detail-actions';
    const tapBtn = document.createElement('button');
    tapBtn.className = 'primary small';
    tapBtn.textContent = '在设备上点击它';
    tapBtn.title = '这一下会真的操作设备（浏览模式下不会自动点）';
    tapBtn.addEventListener('click', () => {
      const cx = Math.round((b[0] + b[2]) / 2);
      const cy = Math.round((b[1] + b[3]) / 2);
      sendInput({ action: 'tap', x: cx, y: cy });
      logOp(`点击控件 ${node.short || node.c}${node.t ? '「' + node.t + '」' : ''} (${cx}, ${cy})`);
    });
    const copyBtn = document.createElement('button');
    copyBtn.className = 'ghost small';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(node, null, 2));
        logOp('已复制控件属性');
      } catch {
        log('复制失败（浏览器未授权剪贴板）', 'warn');
      }
    });
    acts.append(tapBtn, copyBtn);
    box.appendChild(acts);
  }
}

/** 遍历树收集所有带 bounds 的节点，用来画边框 */
function collectBoxes(nodes, out = []) {
  for (const n of nodes || []) {
    if (n.b) out.push(n);
    if (n.ch) collectBoxes(n.ch, out);
  }
  return out;
}

/**
 * 重画浮层：所有控件边框（可选）+ 选中/查看中的控件高亮。
 * 浏览模式下这就是 uiautomatorviewer 的「截图叠加节点框」效果。
 */
function redrawOverlay() {
  if (!overlayCtx || !el.canvas.width) return;
  syncOverlaySize();
  const c = el.canvas;
  const dev = deviceSizeForFrame(c.width, c.height);
  const sx = dev ? c.width / dev.w : 1;
  const sy = dev ? c.height / dev.h : 1;
  const W = el.overlay.width;
  const H = el.overlay.height;

  overlayCtx.clearRect(0, 0, W, H);
  const thin = Math.max(1, Math.round(W / 900));

  if (el.treeShowBoxes?.checked && uiTree.tree) {
    overlayCtx.lineWidth = thin;
    overlayCtx.strokeStyle = 'rgba(59,130,246,0.45)';
    for (const n of collectBoxes(uiTree.tree)) {
      const x = n.b[0] * sx;
      const y = n.b[1] * sy;
      const w = (n.b[2] - n.b[0]) * sx;
      const h = (n.b[3] - n.b[1]) * sy;
      if (w < 2 || h < 2) continue;
      overlayCtx.strokeRect(x, y, w, h);
    }
  }

  const sel = state.selectedNode;
  if (sel) state.highlightCount = (state.highlightCount || 0) + 1;
  if (sel?.b) {
    const x = sel.b[0] * sx;
    const y = sel.b[1] * sy;
    const w = (sel.b[2] - sel.b[0]) * sx;
    const h = (sel.b[3] - sel.b[1]) * sy;
    overlayCtx.lineWidth = Math.max(2, Math.round(W / 400));
    overlayCtx.strokeStyle = 'rgba(34,197,94,0.95)';
    overlayCtx.fillStyle = 'rgba(34,197,94,0.14)';
    overlayCtx.fillRect(x, y, w, h);
    overlayCtx.strokeRect(x, y, w, h);
  }
}

/** 浏览模式下点画面 = 选中该位置的控件（不操作设备） */
async function selectNodeAt(devX, devY) {
  const local = hitTestLocal(devX, devY);
  if (local) {
    const key = findKeyForNode(uiTree.tree, local);
    selectNode(local, key);
    if (el.inspectOnTap?.checked) showInspector(local, devX, devY, null);
    return;
  }
  if (!state.selected) return;
  try {
    const r = await fetch(
      `/api/devices/${encodeURIComponent(state.selected)}/ui-node?x=${devX}&y=${devY}`,
      { signal: AbortSignal.timeout(20000) },
    );
    const data = await r.json();
    if (!data.ok || !data.found) {
      el.treeCoord && (el.treeCoord.textContent = `(${devX}, ${devY}) 没有对应的控件节点`);
      return;
    }
    selectNode(data.node, null);
    if (el.inspectOnTap?.checked) showInspector(data.node, devX, devY, data.path);
  } catch (err) {
    log(`查控件失败：${err.message}`, 'warn');
  }
}

/** 在树里找回某个节点的 key（用于选中态高亮） */
function findKeyForNode(nodes, target, prefix = '') {
  for (let i = 0; i < (nodes || []).length; i++) {
    const n = nodes[i];
    const key = prefix ? `${prefix}.${i}` : String(i);
    if (n === target) return key;
    if (n.ch) {
      const k = findKeyForNode(n.ch, target, key);
      if (k) return k;
    }
  }
  return null;
}

// ---------------- 查看控件属性（操作模式：浮层卡片） ----------------
/** 最近一次查看的控件 */
let lastInspected = null;

/** 在已缓存的树里找包含该点（设备坐标）的最深节点；没有树就返回 null */
function hitTestLocal(devX, devY) {
  if (!uiTree.tree) return null;
  let best = null;
  let bestArea = Infinity;
  const walk = (nodes) => {
    for (const n of nodes) {
      if (n.b) {
        const [x1, y1, x2, y2] = n.b;
        if (devX >= x1 && devX <= x2 && devY >= y1 && devY <= y2) {
          const area = Math.max(1, (x2 - x1) * (y2 - y1));
          if (area < bestArea) {
            best = n;
            bestArea = area;
          }
          if (n.ch) walk(n.ch);
        }
      }
    }
  };
  walk(uiTree.tree);
  return best;
}

function kv(key, value, { hl = false } = {}) {
  const row = document.createElement('div');
  row.className = 'insp-kv';
  const k = document.createElement('span');
  k.className = 'k';
  k.textContent = key;
  const v = document.createElement('span');
  v.className = 'v' + (hl ? ' hl' : '');
  v.textContent = value === '' || value == null ? '—' : String(value);
  row.append(k, v);
  return row;
}

/** 操作模式：画面上弹属性卡 */
function showInspector(node, devX, devY, path) {
  if (!el.inspector) return;
  lastInspected = { node, devX, devY, path };

  el.inspectorTitle.textContent = `${node.short || node.c || 'View'}${node.t || node.d ? '：' + (node.t || node.d) : ''}`;
  const body = el.inspectorBody;
  body.innerHTML = '';

  const b = node.b;
  body.append(
    kv('class', node.c),
    kv('text', node.t, { hl: !!node.t }),
    kv('desc', node.d, { hl: !!node.d }),
    kv('id', node.id),
    kv('package', node.pk),
    kv('bounds', b ? `[${b[0]},${b[1]}][${b[2]},${b[3]}]` : ''),
    kv('尺寸', b ? `${b[2] - b[0]} × ${b[3] - b[1]}` : ''),
    kv('点击点', `(${devX}, ${devY})`),
    kv('可点击', node.k ? '是' : '否', { hl: !!node.k }),
    kv('可滚动', node.s ? '是' : '否'),
    kv('启用', node.en === 0 ? '否' : '是'),
    kv('选中', node.chk ? '是' : '否'),
    kv('层级', String(node.depth ?? '')),
  );

  if (path && path.length) {
    const sep = document.createElement('div');
    sep.className = 'insp-sep';
    const p = document.createElement('div');
    p.className = 'insp-path';
    p.textContent = '路径：' + path.map((x) => x.c || 'View').join(' › ');
    body.append(sep, p);
  }

  el.inspector.classList.remove('hidden');
  state.selectedNode = node;
  redrawOverlay();
  state.inspectedCount = (state.inspectedCount || 0) + 1;
}

function hideInspector() {
  el.inspector?.classList.add('hidden');
  lastInspected = null;
  state.selectedNode = null;
  state.selectedKey = null;
  if (el.treeDetail) el.treeDetail.classList.add('hidden');
  redrawOverlay();
}

/** 操作模式下点击画面后查属性（本地有树秒出，否则问服务端） */
async function inspectAt(devX, devY) {
  if (!el.inspectOnTap?.checked) return;
  const local = hitTestLocal(devX, devY);
  if (local) {
    showInspector(local, devX, devY, null);
    return;
  }
  if (!state.selected) return;
  try {
    const r = await fetch(
      `/api/devices/${encodeURIComponent(state.selected)}/ui-node?x=${devX}&y=${devY}`,
      { signal: AbortSignal.timeout(20000) },
    );
    const data = await r.json();
    if (!data.ok) {
      log(`查控件失败：${data.error || data.message || '未知错误'}`, 'warn');
      return;
    }
    if (!data.found) {
      hideInspector();
      return;
    }
    showInspector(data.node, devX, devY, data.path);
  } catch (err) {
    log(`查控件失败：${err.message}`, 'warn');
  }
}

function sendInput(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    logOp('尚未连接设备，操作已忽略', 'warn');
    return;
  }
  state.ws.send(JSON.stringify({ type: 'input', id: ++inputSeq, payload }));
}

function sendKey(name) {
  sendInput({ action: 'key', name });
  logOp(`按键 ${name}`);
}

// ---------------- 指针手势 ----------------
/**
 * 三种手势走两条路：
 *   点击 / 长按 / 快速滑动 → 传统 input tap|swipe（一次成型，最可靠）
 *   慢速拖拽（拖动图标、拖进度条、慢慢滚列表）→ 实时 motionevent 流
 *     DOWN → MOVE(节流~25Hz) → UP，画面跟着手指走
 *
 * 为什么拖拽要用实时流：老实现是「抬手时补一条 swipe」，
 * 拖动过程中设备端毫无反应，根本没法拖图标/拖进度条。
 */
const DRAG_ENTER_PX = 10; // 超过这个位移且是慢速移动，进入拖拽模式
const DRAG_SLOW_MS = 120; // 按下后这么久还在移动，判为拖拽而不是快速滑
const MOVE_INTERVAL_MS = 26; // 设备端单条 motionevent 约 26ms，与其匹配即可

const gesture = {
  active: false,
  startX: 0,
  startY: 0,
  startAt: 0,
  lastX: 0,
  lastY: 0,
  lastSentAt: 0,
  moved: false,
  dragging: false,
  pointerId: null,
};

function devicePointClamped(x, y) {
  return {
    x: Math.max(0, Math.min(el.canvas.width - 1, Math.round(x))),
    y: Math.max(0, Math.min(el.canvas.height - 1, Math.round(y))),
  };
}

/** 拖拽：传入的都是帧坐标，下发前换算成设备坐标；浮层仍用帧坐标画 */
function beginDrag(fx, fy) {
  const d = frameToDevice(fx, fy);
  if (!d) return;
  gesture.dragging = true;
  sendInput({ action: 'touch', phase: 'down', x: d.x, y: d.y });
  drawGestureOverlay(fx, fy, fx, fy, true);
  logOp(`开始拖拽 (${d.x}, ${d.y})`);
}

function moveDrag(fx, fy) {
  const now = performance.now();
  if (now - gesture.lastSentAt < MOVE_INTERVAL_MS) return; // 节流
  const d = frameToDevice(fx, fy);
  if (!d) return;
  gesture.lastSentAt = now;
  sendInput({ action: 'touch', phase: 'move', x: d.x, y: d.y });
  drawGestureOverlay(gesture.startX, gesture.startY, fx, fy, true);
}

function endDrag(fx, fy) {
  const d = frameToDevice(fx, fy);
  if (!d) return;
  sendInput({ action: 'touch', phase: 'up', x: d.x, y: d.y });
  logOp(`结束拖拽 → (${d.x}, ${d.y})`);
  gesture.dragging = false;
  clearGestureOverlay();
}

/** 在浮层上画手势反馈（按下的点 + 拖动轨迹），让人知道操作被识别了 */
function drawGestureOverlay(fromX, fromY, toX, toY, showTrail) {
  if (!overlayCtx) return;
  syncOverlaySize();
  const w = el.overlay.width;
  if (!w) return;
  // 用设备像素当线宽基准，缩放后视觉粗细才一致
  const lineW = Math.max(3, Math.round(w / 220));
  const r = lineW * 6;

  overlayCtx.clearRect(0, 0, el.overlay.width, el.overlay.height);
  overlayCtx.lineWidth = lineW;
  overlayCtx.strokeStyle = 'rgba(59,130,246,0.95)';
  overlayCtx.fillStyle = 'rgba(59,130,246,0.22)';
  overlayCtx.beginPath();
  overlayCtx.arc(fromX, fromY, r, 0, Math.PI * 2);
  overlayCtx.fill();
  overlayCtx.stroke();

  if (showTrail) {
    overlayCtx.beginPath();
    overlayCtx.moveTo(fromX, fromY);
    overlayCtx.lineTo(toX, toY);
    overlayCtx.strokeStyle = 'rgba(59,130,246,0.7)';
    overlayCtx.stroke();
    overlayCtx.beginPath();
    overlayCtx.arc(toX, toY, r * 0.7, 0, Math.PI * 2);
    overlayCtx.strokeStyle = 'rgba(59,130,246,0.95)';
    overlayCtx.stroke();
  }
}

function clearGestureOverlay() {
  if (!overlayCtx) return;
  overlayCtx.clearRect(0, 0, el.overlay.width, el.overlay.height);
}

/**
 * 手势结束后的淡出。
 * 注意：如果此时属性卡还开着（刚查过控件），不能把手速高亮一起清掉——
 * 点击会先画高亮，160ms 后的清理再把它擦掉（踩过这个竞态）。
 */
function fadeGestureOverlay() {
  if (state.selectedNode) redrawOverlay();
  else clearGestureOverlay();
}

el.canvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  // 手势内部一律用「帧坐标」（画圈、判断距离都用它），
  // 只有真正下发到设备时才换算成设备坐标。
  const f = toFramePoint(ev);
  if (!f) return;
  gesture.active = true;
  gesture.moved = false;
  gesture.dragging = false;
  gesture.startX = f.x;
  gesture.startY = f.y;
  gesture.lastX = f.x;
  gesture.lastY = f.y;
  gesture.startAt = performance.now();
  gesture.lastSentAt = 0;
  gesture.pointerId = ev.pointerId;
  el.canvas.setPointerCapture(ev.pointerId);
  // 浏览模式下不画手势圈（那会盖住控件边框）
  if (!browseMode()) drawGestureOverlay(f.x, f.y, f.x, f.y, false);
});

el.canvas.addEventListener('pointermove', (ev) => {
  if (!gesture.active) return;
  const f = toFramePoint(ev);
  if (!f) return;

  const dist = Math.hypot(f.x - gesture.startX, f.y - gesture.startY);
  if (dist > 6) gesture.moved = true;
  gesture.lastX = f.x;
  gesture.lastY = f.y;

  if (!gesture.dragging) {
    const heldFor = performance.now() - gesture.startAt;
    // 位移够了、且不是「一甩而过」（快速滑动留给 swipe），就升级成实时拖拽
    if (dist > DRAG_ENTER_PX && heldFor > DRAG_SLOW_MS) {
      beginDrag(gesture.startX, gesture.startY);
      moveDrag(f.x, f.y);
    }
    return;
  }
  moveDrag(f.x, f.y);
});

el.canvas.addEventListener('pointerup', (ev) => {
  if (!gesture.active) return;
  gesture.active = false;
  const f = toFramePoint(ev) || { x: gesture.lastX, y: gesture.lastY };

  const dur = performance.now() - gesture.startAt;
  const dist = Math.hypot(f.x - gesture.startX, f.y - gesture.startY);

  if (gesture.dragging) {
    endDrag(f.x, f.y);
    return;
  }

  // 帧坐标 → 设备坐标（下发用）
  const d0 = frameToDevice(gesture.startX, gesture.startY);
  const d1 = frameToDevice(f.x, f.y);
  if (!d0 || !d1) return;

  if (!gesture.moved && dist < 6) {
    if (dur > 700) {
      if (browseMode()) {
        // 浏览模式只查看，不操作设备
        selectNodeAt(d0.x, d0.y);
        return;
      }
      sendInput({ action: 'longPress', x: d0.x, y: d0.y, duration: Math.min(2000, Math.round(dur)) });
      logOp(`长按 (${d0.x}, ${d0.y})`);
    } else {
      if (browseMode()) {
        // 控件树标签下：点击 = 查看该位置控件，不发给设备
        selectNodeAt(d0.x, d0.y);
        setTimeout(fadeGestureOverlay, 160);
        return;
      }
      sendInput({ action: 'tap', x: d0.x, y: d0.y });
      logOp(`点击 (${d0.x}, ${d0.y})`);
    }
  } else {
    if (browseMode()) {
      // 浏览模式下拖动也只当作查看（不滑动设备）
      selectNodeAt(d1.x, d1.y);
      setTimeout(fadeGestureOverlay, 160);
      return;
    }
    const duration = Math.max(80, Math.min(1500, Math.round(dur)));
    sendInput({
      action: 'swipe',
      x1: d0.x,
      y1: d0.y,
      x2: d1.x,
      y2: d1.y,
      duration,
    });
    logOp(`滑动 (${d0.x}, ${d0.y}) → (${d1.x}, ${d1.y}) ${duration}ms`);
  }
  // 手势结束后淡出反馈
  setTimeout(fadeGestureOverlay, 160);
});

el.canvas.addEventListener('pointercancel', () => {
  if (gesture.dragging) {
    sendInput({ action: 'touch', phase: 'up', x: gesture.lastX, y: gesture.lastY });
    gesture.dragging = false;
  }
  gesture.active = false;
});

// 鼠标滚轮 → 上下滑动
let wheelBusy = false;
el.canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault();
    if (wheelBusy) return;
    wheelBusy = true;
    setTimeout(() => (wheelBusy = false), 120);

    const rect = el.canvas.getBoundingClientRect();
    const dev = deviceSizeForFrame(el.canvas.width, el.canvas.height);
    if (!dev) return;
    // 用「画面内的相对位置」换成设备坐标，避免帧被下采样后算错
    const cx = Math.round(((ev.clientX - rect.left) / rect.width) * dev.w);
    const step = Math.round(dev.h * 0.45);
    const dir = ev.deltaY > 0 ? 1 : -1;
    const y1 = dir > 0 ? Math.round(dev.h * 0.75) : Math.round(dev.h * 0.25);
    const y2 = y1 - dir * step;
    sendInput({
      action: 'swipe',
      x1: Math.max(1, Math.min(dev.w - 1, cx)),
      y1: Math.max(1, Math.min(dev.h - 1, y1)),
      x2: Math.max(1, Math.min(dev.w - 1, cx)),
      y2: Math.max(1, Math.min(dev.h - 1, y2)),
      duration: 180,
    });
    logOp(`滚轮${dir > 0 ? '下滑' : '上滑'} x=${cx}`);
  },
  { passive: false },
);

// ---------------- 工具栏 ----------------
el.toolbar.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-key]');
  if (!btn) return;
  sendKey(btn.dataset.key);
});

el.modeSelect.addEventListener('change', () => {
  state.mode = el.modeSelect.value === 'video' ? 'video' : 'frames';
  logOp(`切换为${state.mode === 'video' ? '视频' : '截图'}模式`);
  if (state.selected) selectDevice(state.selected);
});

el.widthSelect.addEventListener('change', () => {
  const width = Number(el.widthSelect.value) || 720;
  if (state.mode === 'video') {
    // 编码尺寸只在启动时生效，重连一次
    if (state.selected) selectDevice(state.selected);
    return;
  }
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'config', width }));
    logOp(`清晰度切换为 ${width}px`);
  }
});

el.fpsSelect.addEventListener('change', () => {
  const fps = Number(el.fpsSelect.value) || 8;
  if (state.mode === 'video') {
    if (state.selected) selectDevice(state.selected);
    return;
  }
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'config', fps }));
    logOp(`帧率切换为 ${fps}`);
  }
});

// ---------------- 文本输入 ----------------
function sendText() {
  const text = el.textInput.value;
  if (!text) {
    logOp('文本为空', 'warn');
    return;
  }
  sendInput({ action: 'text', text });
  logOp(`发送文本（${text.length} 字）`);
  if (el.clearAfterSend.checked) el.textInput.value = '';
}

el.sendTextBtn.addEventListener('click', sendText);
el.textInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    sendText();
  }
});

// ---------------- 键盘透传 ----------------
const KEY_MAP = {
  Escape: 'back',
  Enter: 'enter',
  Backspace: 'delete',
  Tab: 'tab',
  ArrowUp: 'dpadUp',
  ArrowDown: 'dpadDown',
  ArrowLeft: 'dpadLeft',
  ArrowRight: 'dpadRight',
  F5: 'wake',
};

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && lastInspected) {
    hideInspector();
    return;
  }
  if (!el.keyPassthrough.checked) return;
  const tag = ev.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const mapped = KEY_MAP[ev.key];
  if (!mapped) return;
  ev.preventDefault();
  sendKey(mapped);
});

// ---------------- 延迟探针（?probe=1） ----------------
// 触发一次设备侧整屏变化（通知栏展开/收起），记录「命令发出 → 画面真的渲染出来」的耗时。
// 这个数字包含设备端渲染 + 编码 + 传输 + 解码 + 绘制，就是用户按下去能看到的延迟。
const probe = {
  active: new URLSearchParams(location.search).has('probe'),
  samples: [],
  waiting: false,
  targetLuma: null,
  lastLuma: null,
  t0: 0,
  round: 0,
  rounds: 8,
};

function sampleLuminance() {
  const c = el.canvas;
  if (!c.width || !c.height) return null;
  const w = Math.min(160, c.width);
  const h = Math.min(80, c.height);
  const x = Math.round((c.width - w) / 2);
  const y = Math.round(c.height * 0.12);
  try {
    const data = ctx.getImageData(x, y, w, h).data;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 16) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      n++;
    }
    return sum / n;
  } catch {
    return null;
  }
}

function statsOf(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return {
    n: s.length,
    min: Math.round(s[0]),
    avg: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
    p50: Math.round(pick(0.5)),
    p95: Math.round(pick(0.95)),
    max: Math.round(s[s.length - 1]),
  };
}

function probeOnFrame() {
  if (!probe.active || !probe.waiting) return;
  const luma = sampleLuminance();
  if (luma == null) return;
  probe.lastLuma = luma;
  if (probe.targetLuma == null) return;
  if (Math.abs(luma - probe.targetLuma) > 6) {
    const latency = Date.now() - probe.t0;
    probe.waiting = false;
    probe.samples.push(latency);
    // 服务端发出这一帧 → 画出屏幕的时间：这才是我们这条链路的真实延迟
    if (videoPlayer.lastDrawnSendMs) {
      probe.renderLags = probe.renderLags || [];
      probe.renderLags.push(Date.now() - videoPlayer.lastDrawnSendMs);
    }
    log(`探针 #${probe.samples.length}: ${latency}ms`, 'info');
    postReport();
  }
}

async function runProbe() {
  try {
    await runProbeInner();
  } catch (err) {
    log(`探针异常：${err.message}`, 'err');
    postReport({ probeError: String(err && err.message) });
  }
}

async function runProbeInner() {
  if (!probe.active) return;
  if (!state.selected || !state.connected || !state.videoInfo) {
    setTimeout(runProbe, 1000);
    return;
  }
  log(`探针第 ${probe.round + 1}/${probe.rounds} 轮`, 'info');
  if (probe.round >= probe.rounds) {
    probe.result = {
      endToEnd: statsOf(probe.samples),
      pipeline: statsOf(probe.renderLags || []),
      adbMs: probe.adbMs,
    };
    log(`探针完成：${JSON.stringify(probe.result)}`, 'ok');
    postReport();
    return;
  }

  probe.round += 1;

  // 1) 准备：把前台切回设置页（白底），这一步不计延迟
  try {
    await fetch('/api/probe/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial: state.selected, kind: 'prep' }),
    });
  } catch {
    /* ignore */
  }
  await new Promise((r) => setTimeout(r, 1200));
  probe.targetLuma = sampleLuminance();

  // 2) 计量：按 HOME 立即回桌面，等画面真的变
  try {
    const res = await fetch('/api/probe/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial: state.selected, kind: 'home' }),
    });
    const data = await res.json();
    probe.t0 = data.t0;
    probe.adbMs = data.adbMs;
    probe.waiting = true;
    setTimeout(() => {
      if (probe.waiting) {
        probe.waiting = false;
        log(`探针 #${probe.round} 未检测到画面变化（基线亮度 ${Math.round(probe.targetLuma)}，最后 ${Math.round(probe.lastLuma ?? -1)}）`, 'warn');
        postReport({
          probeDebug: `round${probe.round} 未命中 target=${Math.round(probe.targetLuma)} last=${Math.round(probe.lastLuma ?? -1)} samples=${probe.samples.length}`,
        });
      }
    }, 2000);
  } catch (err) {
    log(`探针触发失败：${err.message}`, 'err');
  }

  setTimeout(runProbe, 2200);
}

// ---------------- 客户端状态上报（健康度，也用于自动化验证） ----------------
// 每个页面实例一个会话 id，便于区分多个标签页
const SESSION = Math.random().toString(36).slice(2, 8);

function postReport(extra = {}) {
  const payload = {
    session: SESSION,
    serial: state.selected,
    mode: state.mode,
    connected: state.connected,
    totalFrames: (videoPlayer.totalFrames || 0) + (state.totalFrames || 0),
    videoFps: state.videoFps,
    codec: state.videoInfo?.codec || videoPlayer.codecUsed || '',
    resolution: state.frameWidth ? `${state.frameWidth}x${state.frameHeight}` : '',
    decodeErrors: videoPlayer.decodeErrors || 0,
    needKeyCount: videoPlayer.needKeyCount || 0,
    staleStreamDropped: videoPlayer.staleStreamDropped || 0,
    droppedFrames: videoPlayer.dropped || 0,
    streamId: videoPlayer.streamId || 0,
    skippedUntilKey: videoPlayer.skippedUntilKey || 0,
    canvasVisible: el.canvas.classList.contains('visible'),
    decodeLag: statsOf(videoPlayer.lagSamples || []),
    pipeLag: statsOf(videoPlayer.renderLags || []),
    probeActive: probe.active,
    probeRound: probe.round,
    probeResult: probe.result || null,
    probeSamples: probe.samples.length ? probe.samples.slice() : null,
    ...extra,
  };
  return fetch('/api/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

setInterval(() => {
  if (!state.selected || !state.connected) return;
  fitCanvas(); // 布局变化后自愈（ResizeObserver 偶尔会在容器定型前触发）
  postReport();
}, 3000);

// ---------------- 启动 ----------------
// 把探针结果挂到 window 上，便于自动化脚本（CDP）读取
Object.defineProperty(window, '__probe', { get: () => probe });
// 解码器状态也给自动化脚本用（module 作用域里的常量在 CDP 里取不到）
Object.defineProperty(window, '__video', { get: () => videoPlayer });
// 调试/自动化用：手动触发一次「查控件属性」
Object.defineProperty(window, '__inspect', { value: (x, y) => inspectAt(x, y) });
Object.defineProperty(window, '__inspectorState', {
  get: () => ({
    highlighted: state.highlightCount || 0,
    shown: state.inspectedCount || 0,
    overlay: [el.overlay?.width || 0, el.overlay?.height || 0],
    last: lastInspected ? { c: lastInspected.node?.c, b: lastInspected.node?.b } : null,
  }),
});

// 日志标签切换 / 清空
for (const btn of document.querySelectorAll('.log-tab')) {
  btn.addEventListener('click', () => {
    const ch = btn.dataset.log === 'app' ? 'app' : btn.dataset.log === 'tree' ? 'tree' : 'ops';
    switchLog(ch);
  });
}
el.clearLogs?.addEventListener('click', () => {
  if (logState.active === 'tree') {
    uiTree.tree = null;
    uiTree.updatedAt = 0;
    requestTreeRefresh();
    return;
  }
  const pane = logPane(logState.active);
  if (pane) pane.innerHTML = '';
  logState.unread[logState.active] = 0;
  renderLogCounts();
});

// 控件树的交互
el.treeFilter?.addEventListener('input', () => renderTree());
el.treeOnlyClickable?.addEventListener('change', () => renderTree());
el.treeShowBoxes?.addEventListener('change', () => redrawOverlay());
el.treeRefresh?.addEventListener('click', () => requestTreeRefresh());
el.treeExpandAll?.addEventListener('click', () => {
  const expanding = el.treeExpandAll.textContent === '展开';
  state.collapsed = new Set();
  if (expanding) {
    // 全部展开（本来就是展开的，按钮只是切个状态）
    el.treeExpandAll.textContent = '折叠';
  } else {
    // 全部折叠：把有子节点的都收起来
    const collapseAll = (nodes, prefix) => {
      (nodes || []).forEach((n, i) => {
        const key = prefix ? `${prefix}.${i}` : String(i);
        if (n.ch && n.ch.length) {
          state.collapsed.add(key);
          collapseAll(n.ch, key);
        }
      });
    };
    collapseAll(uiTree.tree, '');
    el.treeExpandAll.textContent = '展开';
  }
  renderTree();
});

// 浏览模式：鼠标在画面上移动时显示设备坐标（uiautomatorviewer 那样）
el.canvas.addEventListener('pointermove', (ev) => {
  if (!browseMode() || !el.treeCoord) return;
  const f = toFramePoint(ev);
  if (!f) return;
  const d = frameToDevice(f.x, f.y);
  if (d) el.treeCoord.textContent = `指针设备坐标：${d.x}, ${d.y}`;
});

// 属性卡
el.inspectorClose?.addEventListener('click', () => hideInspector());
el.inspectorCopy?.addEventListener('click', async () => {
  if (!lastInspected) return;
  const { node, devX, devY, path } = lastInspected;
  const text = JSON.stringify({ tap: { x: devX, y: devY }, node, path: path || undefined }, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    logOp('已复制控件属性到剪贴板');
  } catch {
    log('复制失败（浏览器未授权剪贴板）', 'warn');
  }
});

// 默认停在「操作日志」标签
switchLog('ops');
// 「点击看属性」只在控件树标签下有意义，初始隐藏
if (el.inspectToggle) el.inspectToggle.style.display = 'none';
el.refreshBtn.addEventListener('click', () => {
  logOp('手动刷新设备列表');
  refreshDevices();
});
window.addEventListener('beforeunload', () => {
  state.manualClose = true;
  state.ws?.close();
});

log('页面已加载，正在读取设备…', 'info');

// 支持用 URL 参数覆盖初始设置：?probe=1&width=480&fps=30
const urlParams = new URLSearchParams(location.search);
if (urlParams.get('width')) el.widthSelect.value = urlParams.get('width');
if (urlParams.get('fps')) el.fpsSelect.value = urlParams.get('fps');

state.mode = el.modeSelect.value === 'video' ? 'video' : 'frames';
if (state.mode === 'video' && !VideoPlayer.supported()) {
  log('当前浏览器不支持 WebCodecs，默认使用截图模式', 'warn');
  el.modeSelect.value = 'frames';
  state.mode = 'frames';
}
refreshDevices();
setInterval(() => refreshDevices({ silent: true }), 2500);
setInterval(() => {
  // 视频模式在静态画面下本来就不出帧（scrcpy 不重复编码），不报警
  if (state.mode !== 'frames') return;
  if (state.connected && state.lastFrameAt && performance.now() - state.lastFrameAt > 4000) {
    log('超过 4 秒没有新画面，可能设备息屏或 adb 卡住', 'warn');
    state.lastFrameAt = performance.now();
  }
}, 4000);
