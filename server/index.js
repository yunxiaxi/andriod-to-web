/**
 * 本机 ADB 投屏服务：HTTP API + WebSocket 帧流 + 静态网页。
 *
 * 默认只绑 127.0.0.1 —— 能调用 ADB 输入就等于能远程操作手机，不要随手开到公网/局域网。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureAdbServer,
  adbVersion,
  adbHost,
  adbExec,
  listDevices,
  deviceInfo,
  hasAdbKeyboard,
  AdbError,
} from './adb.js';
import { capturePng, getHub, hubSnapshot } from './stream.js';
import { getVideoStream, videoSnapshot, stopAllVideoStreams } from './video.js';
import { getTouchMonitor, stopTouchMonitor, touchMonitorSnapshot } from './device-events.js';
import { getUiTreeSource, refreshUiTree, stopUiTreeSource, uiTreeSnapshot } from './ui-tree.js';
import { dispatch, releaseTouch, KEYCODES } from './input.js';
import { handleUpgrade } from './ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..', 'web');

const PORT = Number(process.env.PORT || 7788);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res, err) {
  const status =
    err?.kind === 'bad-request' ? 400 : err?.kind === 'no-device' ? 404 : err?.kind === 'offline' ? 409 : 500;
  sendJson(res, status, {
    ok: false,
    kind: err?.kind || 'error',
    message: err?.message || String(err),
    stderr: err?.stderr || undefined,
  });
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new AdbError('请求体过大', { kind: 'bad-request' });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new AdbError('请求体不是合法 JSON', { kind: 'bad-request' });
  }
}

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''));
  const target = path.resolve(WEB_ROOT, rel);
  if (!target.startsWith(WEB_ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await fs.readFile(target);
    res.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  const { pathname, searchParams } = url;

  try {
    // ---------- 健康检查 ----------
    if (pathname === '/api/health') {
      let version = '';
      let serverOk = true;
      try {
        version = await adbVersion();
      } catch (e) {
        serverOk = false;
        version = `adb server 不可用：${e.message}`;
      }
      return sendJson(res, 200, {
        ok: serverOk,
        adb: `${process.env.ADB_HOST || '127.0.0.1'}:${process.env.ADB_PORT || 5037}`,
        adbVersion: version,
        hubs: hubSnapshot(),
        video: videoSnapshot(),
        touch: touchMonitorSnapshot(),
        uiTree: uiTreeSnapshot(),
        keys: Object.keys(KEYCODES),
      });
    }

    // ---------- 设备列表 ----------
    if (pathname === '/api/devices' && req.method === 'GET') {
      const devices = await listDevices();
      return sendJson(res, 200, { ok: true, devices });
    }

    // ---------- 设备详情 ----------
    const infoMatch = pathname.match(/^\/api\/devices\/([^/]+)\/info$/);
    if (infoMatch && req.method === 'GET') {
      const serial = decodeURIComponent(infoMatch[1]);
      const info = await deviceInfo(serial);
      const ime = await hasAdbKeyboard(serial);
      return sendJson(res, 200, { ok: true, info, capabilities: { adbKeyboard: ime } });
    }

    // ---------- 单帧截图 ----------
    const snapMatch = pathname.match(/^\/api\/devices\/([^/]+)\/snapshot$/);
    if (snapMatch && req.method === 'GET') {
      const serial = decodeURIComponent(snapMatch[1]);
      const width = Number(searchParams.get('width')) || 720;
      const frame = await capturePng(serial, width);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': frame.png.length,
        'cache-control': 'no-store',
        'x-frame-width': String(frame.width),
        'x-frame-height': String(frame.height),
      });
      return res.end(frame.png);
    }

    // ---------- 输入注入 ----------
    const inputMatch = pathname.match(/^\/api\/devices\/([^/]+)\/input$/);
    if (inputMatch && req.method === 'POST') {
      const serial = decodeURIComponent(inputMatch[1]);
      const body = await readBody(req);
      const result = await dispatch(serial, body);
      // 操作后立刻刷新控件树（只影响订阅中的客户端）
      refreshUiTree(serial);
      return sendJson(res, 200, { ok: true, result });
    }

    // ---------- 延迟探针：触发一次设备侧画面变化，返回服务器时间戳 ----------
    if (pathname === '/api/probe/trigger' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      const serial = String(body.serial || '');
      const kind = String(body.kind || 'home');
      const t0 = Date.now();
      // 只计量「瞬时画面变化」：HOME 回桌面（设置页白底 → 壁纸桌面，亮度剧变）。
      // prep 用于把前台切回设置页，不计入延迟。
      const cmd =
        kind === 'prep'
          ? 'am start -a android.settings.SETTINGS'
          : kind === 'expand'
            ? 'cmd statusbar expand-notifications'
            : kind === 'collapse'
              ? 'cmd statusbar collapse'
              : 'input keyevent KEYCODE_HOME';
      await adbExec(serial, cmd, { timeout: 8000 });
      return sendJson(res, 200, { ok: true, t0, adbMs: Date.now() - t0, kind, measured: kind === 'home' });
    }

    // ---------- 调试：注入一条「设备端事件」，用于验证/演示链路（仅本机） ----------
    if (pathname === '/api/debug/device-event' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      const serial = String(body.serial || '');
      const ev = {
        type: 'device-event',
        source: 'device',
        kind: body.kind || 'touch',
        action: body.action || 'tap',
        x: Number(body.x) || 0,
        y: Number(body.y) || 0,
        x2: Number(body.x2) || Number(body.x) || 0,
        y2: Number(body.y2) || Number(body.y) || 0,
        duration: Number(body.duration) || 0,
        distance: Number(body.distance) || 0,
        at: Date.now(),
        synthetic: true,
      };
      broadcastToDevice(serial, ev);
      return sendJson(res, 200, { ok: true, sent: ev, subscribers: deviceEventConns.get(serial)?.size || 0 });
    }

    // ---------- 查询某个坐标点上的控件（点击画面时用） ----------
    const nodeMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ui-node$/);
    if (nodeMatch && req.method === 'GET') {
      const serial = decodeURIComponent(nodeMatch[1]);
      const x = Number(searchParams.get('x'));
      const y = Number(searchParams.get('y'));
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return sendJson(res, 400, { ok: false, message: '需要 x / y 参数（设备坐标）' });
      }
      const fresh = searchParams.get('fresh') === '1';
      const src = getUiTreeSource(serial);
      const out = await src.nodeAt(x, y, { fresh });
      return sendJson(res, 200, out);
    }

    // ---------- 控件树（抓取一次，供调试/脚本使用） ----------
    const uiMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ui-tree$/);
    if (uiMatch && req.method === 'GET') {
      const serial = decodeURIComponent(uiMatch[1]);
      const src = getUiTreeSource(serial);
      // 强制抓一次新的（不用缓存），HTTP 调用方通常想要「此刻」的界面
      const snap = await src.dumpNow();
      return sendJson(res, 200, { ok: !snap.error, ...snap });
    }

    // ---------- 客户端自报状态（前端渲染/解码健康度，供自测与排查用） ----------
    if (pathname === '/api/report' && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      // 按「会话」存：多个标签页并存时不会互相覆盖
      const key = String(body.session || body.serial || 'unknown');
      clientReports.set(key, { ...body, at: Date.now() });
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/report' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, reports: Object.fromEntries(clientReports) });
    }

    // ---------- 静态资源 ----------
    if (req.method === 'GET' || req.method === 'HEAD') {
      return await serveStatic(req, res, pathname);
    }

    res.writeHead(405).end('method not allowed');
  } catch (err) {
    if (res.headersSent) {
      res.end();
      return;
    }
    sendError(res, err);
  }
});

// ---------- 客户端自报状态（用于验证解码是否真的出画） ----------
const clientReports = new Map();

// ---------- 设备端事件（物理触摸）→ 广播给网页 ----------
const deviceEventConns = new Map(); // serial -> Set<WsConnection>
const deviceEventTimers = new Map(); // serial -> idle timer

function broadcastToDevice(serial, obj) {
  const set = deviceEventConns.get(serial);
  if (!set) return;
  const text = JSON.stringify(obj);
  for (const c of set) {
    try {
      c.sendText(text);
    } catch {
      /* ignore */
    }
  }
}

async function subscribeDeviceEvents(serial, conn) {
  let set = deviceEventConns.get(serial);
  if (!set) {
    set = new Set();
    deviceEventConns.set(serial, set);
  }
  set.add(conn);

  conn.on('close', () => {
    const s = deviceEventConns.get(serial);
    if (!s) return;
    s.delete(conn);
    if (s.size === 0) {
      // 没人看了就停掉监听（延迟一点，避免切换页面时反复起停）
      clearTimeout(deviceEventTimers.get(serial));
      const timer = setTimeout(async () => {
        const now = deviceEventConns.get(serial);
        if (now && now.size > 0) return;
        deviceEventConns.delete(serial);
        stopTouchMonitor(serial);
      }, 60000);
      timer.unref?.();
      deviceEventTimers.set(serial, timer);
    }
  });

  // 首个观察者到来时启动监听
  if (set.size === 1) {
    try {
      const info = await deviceInfo(serial);
      const monitor = await getTouchMonitor(serial, { deviceW: info.width, deviceH: info.height });

      if (!monitor._wired) {
        monitor._wired = true;
        monitor.on('touch', (ev) => {
          broadcastToDevice(serial, {
            type: 'device-event',
            source: 'device',
            kind: 'touch',
            action: ev.action,
            x: ev.x,
            y: ev.y,
            x2: ev.x2,
            y2: ev.y2,
            duration: ev.duration,
            distance: ev.distance,
            at: Date.now(),
          });
        });
        monitor.on('unavailable', (reason) => {
          broadcastToDevice(serial, { type: 'device-event', source: 'device', kind: 'unavailable', reason });
        });
        monitor.on('error', (err) => {
          broadcastToDevice(serial, {
            type: 'device-event',
            source: 'device',
            kind: 'error',
            message: err?.message || String(err),
          });
        });
      }

      if (!monitor.running) await monitor.start();
      if (monitor.running) {
        conn.sendJson({
          type: 'device-event',
          source: 'device',
          kind: 'ready',
          device: monitor.device?.path,
          range: monitor.device ? `${monitor.device.maxX}x${monitor.device.maxY}` : null,
        });
      }
    } catch (err) {
      conn.sendJson({
        type: 'device-event',
        source: 'device',
        kind: 'error',
        message: `设备事件监听启动失败：${err.message}`,
      });
    }
  }
}

// ---------- WebSocket：实时帧流 + 输入通道 ----------
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  handleUpgrade(req, socket, head, async (conn) => {
    const serial = url.searchParams.get('serial') || '';
    const mode = url.searchParams.get('mode') === 'video' ? 'video' : 'frames';
    const width = Math.max(120, Math.min(1920, Number(url.searchParams.get('width')) || 720));
    const fps = Math.max(1, Math.min(120, Number(url.searchParams.get('fps')) || (mode === 'video' ? 30 : 8)));
    // 帧率越高越吃带宽：30fps 给 4M，60fps 给 8M，更高给 12M
    const defaultBitRate = fps <= 30 ? 4_000_000 : fps <= 60 ? 8_000_000 : 12_000_000;
    const bitRate = Math.max(
      500_000,
      Math.min(40_000_000, Number(url.searchParams.get('bitrate')) || defaultBitRate),
    );

    if (!serial) {
      conn.sendJson({ type: 'error', kind: 'bad-request', message: '缺少 serial 参数' });
      conn.close(1008, 'missing serial');
      return;
    }

    conn.sendJson({ type: 'hello', serial, mode, requestedWidth: width, requestedFps: fps });

    // 接入设备端事件（物理触摸）并广播给这台设备的所有观察者
    subscribeDeviceEvents(serial, conn);

    // 控件树：客户端发 {type:'ui-tree-subscribe'} 才开始推送（省资源）
    conn.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg?.type === 'ui-tree-subscribe') {
        getUiTreeSource(serial).subscribe(conn);
      } else if (msg?.type === 'ui-tree-unsubscribe') {
        getUiTreeSource(serial).subs?.delete(conn);
      } else if (msg?.type === 'ui-tree-refresh') {
        refreshUiTree(serial);
      }
    });

    // 连接断开时如果还按着手指，补一个 UP
    conn.on('close', () => {
      if (conn.touchActive) releaseTouch(serial).catch(() => {});
    });

    // 输入指令
    conn.on('message', async (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        conn.sendJson({ type: 'error', kind: 'bad-request', message: '消息不是合法 JSON' });
        return;
      }
      if (msg?.type === 'config') {
        if (Number(msg.width)) conn.streamWidth = Math.max(120, Math.min(1920, Number(msg.width)));
        if (Number(msg.fps)) conn.streamFps = Math.max(1, Math.min(20, Number(msg.fps)));
        conn.sendJson({ type: 'config', width: conn.streamWidth, fps: conn.streamFps });
        return;
      }
      if (msg?.type === 'input') {
        try {
          const payload = msg.payload || {};
          // 记录是谁在按着，断线时好补 UP，避免设备端手势悬着
          if (payload.action === 'touch') {
            conn.touchActive = payload.phase !== 'up';
          }
          const result = await dispatch(serial, payload);
          // 操作后立刻刷新控件树（比等下一轮轮询快）
          refreshUiTree(serial);
          conn.sendJson({ type: 'input-ack', id: msg.id ?? null, result });
        } catch (err) {
          conn.sendJson({
            type: 'input-error',
            id: msg.id ?? null,
            kind: err?.kind || 'error',
            message: err?.message || String(err),
          });
        }
      }
    });

    if (mode === 'video') {
      // 视频通道：服务端独占 scrcpy 流，再扇出给所有浏览器
      conn.streamWidth = width;
      conn.streamFps = fps;
      const stream = getVideoStream(serial);
      // 把设备真实分辨率塞进去，随 video-config 一起下发（点击换算要用）
      deviceInfo(serial)
        .then((info) => stream.setDeviceSize(info.width, info.height))
        .catch(() => {});
      stream.subscribe(conn, { width, fps });
      return;
    }

    const hub = getHub(serial);
    hub.subscribe(conn, { width, fps });
  });
});

const adbState = await ensureAdbServer();

server.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  console.log(`[adb-web] 服务已启动：${base}`);
  console.log(`[adb-web] adb server：${process.env.ADB_HOST || '127.0.0.1'}:${process.env.ADB_PORT || 5037}`);
  if (!adbState.ok) {
    console.warn(`[adb-web] 警告：${adbState.message}`);
  } else if (adbState.started) {
    console.log('[adb-web] 已自动启动 adb server');
  }
  console.log('[adb-web] 打开上面的地址即可看到设备画面');
});

process.on('SIGTERM', () => {
  stopAllVideoStreams();
  for (const serial of deviceEventConns.keys()) stopTouchMonitor(serial);
  for (const serial of deviceEventConns.keys()) stopUiTreeSource(serial);
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  stopAllVideoStreams();
  for (const serial of deviceEventConns.keys()) stopTouchMonitor(serial);
  for (const serial of deviceEventConns.keys()) stopUiTreeSource(serial);
  server.close(() => process.exit(0));
});
process.on('exit', () => {
  stopAllVideoStreams();
  for (const serial of deviceEventConns.keys()) stopTouchMonitor(serial);
});
