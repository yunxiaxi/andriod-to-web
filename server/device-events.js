/**
 * 设备端事件监听：读取触摸屏原始输入，识别「有人在设备上点/滑/长按」。
 *
 * 为什么要走 /dev/input（getevent）而不是别的：
 *  - `adb shell input tap` 这类注入是走 InputManager 的，不会经过 /dev/input，
 *    **所以网页端的操作不会在这里重复出现**，天然不会自己回声、不需要去重；
 *  - 只有真正发生在设备上的触摸（手指、触控笔）才会出现在这里。
 *
 * 实测（Android 13 车机）：/dev/input/event0 是触摸屏，MT protocol B，
 *   BTN_TOUCH DOWN/UP + ABS_MT_POSITION_X/Y + SYN_REPORT。
 * shell 用户属于 input 组，可以直接读。
 *
 * 坐标是**触摸设备的原始坐标**（0..maxX / 0..maxY），换算到设备像素后
 * 与网页端点击使用的坐标系一致，方便两条来源放在一起看。
 */
import { EventEmitter } from 'node:events';
import { adbOpenExec, adbText } from './adb.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找出触摸屏设备节点（有 ABS_MT_POSITION_X 的那个）及其坐标范围 */
async function discoverTouchDevice(serial) {
  const out = await adbText(serial, 'getevent -pl 2>/dev/null', { timeout: 15000 }).catch(() => '');
  const blocks = out.split(/add device \d+:/).slice(1);
  for (const block of blocks) {
    if (!block.includes('ABS_MT_POSITION_X')) continue;
    const pathMatch = block.match(/^\s*(\/dev\/input\/event\d+)/);
    const maxX = block.match(/ABS_MT_POSITION_X\s*:\s*value -?\d+, min -?\d+, max (-?\d+)/);
    const maxY = block.match(/ABS_MT_POSITION_Y\s*:\s*value -?\d+, min -?\d+, max (-?\d+)/);
    if (!pathMatch) continue;
    return {
      path: pathMatch[1],
      maxX: maxX ? Number(maxX[1]) : 0,
      maxY: maxY ? Number(maxY[1]) : 0,
    };
  }
  return null;
}

/**
 * 解析 getevent -lt 的输出行：
 *   [     854.126491] EV_ABS       ABS_MT_POSITION_X    0000058c
 *   [     854.126491] EV_KEY       BTN_TOUCH            DOWN
 */
const LINE_RE = /\[\s*([\d.]+)\]\s+(\S+)\s+(\S+)(?:\s+(\S+))?/;

export class DeviceTouchMonitor extends EventEmitter {
  constructor(serial, { deviceW = 0, deviceH = 0 } = {}) {
    super();
    this.serial = serial;
    this.deviceW = deviceW;
    this.deviceH = deviceH;
    this.socket = null;
    this.running = false;
    this.device = null;
    this.buffer = '';
    this.gesture = null;
    this.lastEmitAt = 0;
    this.on('error', () => {}); // 避免 EventEmitter 的 error 事件把进程打崩
  }

  async start() {
    if (this.running) return true;
    this.device = await discoverTouchDevice(this.serial);
    if (!this.device) {
      this.emit('unavailable', '没找到触摸屏设备节点');
      return false;
    }

    this.running = true;
    try {
      this.socket = await adbOpenExec(this.serial, `getevent -lt ${this.device.path}`, { timeout: 15000 });
    } catch (err) {
      this.running = false;
      this.emit('error', err);
      return false;
    }

    this.socket.on('data', (d) => this.#onData(d));
    this.socket.on('close', () => {
      this.running = false;
      this.socket = null;
      this.emit('closed');
    });
    this.socket.on('error', (err) => {
      this.running = false;
      this.emit('error', err);
    });

    this.emit('ready', this.device);
    return true;
  }

  stop() {
    this.running = false;
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.gesture = null;
  }

  /** 仅供测试：直接喂一行 getevent 文本 */
  _testLine(line) {
    this.#onLine(line);
  }

  #onData(chunk) {
    this.buffer += chunk.toString('utf8');
    // 保留最后半行，避免把行截断
    const idx = this.buffer.lastIndexOf('\n');
    if (idx < 0) return;
    const text = this.buffer.slice(0, idx);
    this.buffer = this.buffer.slice(idx + 1);
    for (const line of text.split('\n')) this.#onLine(line);
  }

  #onLine(line) {
    const m = LINE_RE.exec(line);
    if (!m) return;
    const [, ts, type, code, value] = m;

    if (type === 'EV_KEY' && code === 'BTN_TOUCH') {
      if (String(value).trim() === 'DOWN') this.#begin(Number(ts));
      else if (String(value).trim() === 'UP') this.#finish(Number(ts));
      return;
    }

    if (type === 'EV_ABS') {
      const v = parseInt(String(value || '').trim(), 16);
      if (code === 'ABS_MT_TRACKING_ID') {
        // -1(0xffffffff) 表示手指抬起
        if (v === -1 || String(value).trim().toLowerCase() === 'ffffffff') {
          if (this.gesture) this.#finish(Number(ts));
        } else if (!this.gesture) {
          this.#begin(Number(ts));
        }
        return;
      }
      if (!this.gesture) return;
      if (code === 'ABS_MT_POSITION_X') {
        this.gesture.x = v;
        if (this.gesture.startX == null) this.gesture.startX = v;
        this.gesture.lastAt = Number(ts);
      } else if (code === 'ABS_MT_POSITION_Y') {
        this.gesture.y = v;
        if (this.gesture.startY == null) this.gesture.startY = v;
        this.gesture.lastAt = Number(ts);
      }
      return;
    }
  }

  #begin(ts) {
    this.gesture = {
      startX: null,
      startY: null,
      x: null,
      y: null,
      startAt: ts,
      lastAt: ts,
      maxDist: 0,
      started: true,
    };
  }

  #finish(ts) {
    const g = this.gesture;
    this.gesture = null;
    if (!g || g.x == null || g.y == null) return;

    const startX = g.startX ?? g.x;
    const startY = g.startY ?? g.y;
    const durationMs = Math.max(0, Math.round((ts - g.startAt) * 1000));
    const dist = Math.hypot(g.x - startX, g.y - startY);

    let action = 'tap';
    if (dist > 40) action = 'swipe';
    else if (durationMs >= 700) action = 'longPress';

    this.#emitEvent({
      action,
      x: this.#toDeviceX(startX),
      y: this.#toDeviceY(startY),
      x2: this.#toDeviceX(g.x),
      y2: this.#toDeviceY(g.y),
      duration: durationMs,
      distance: Math.round(dist),
    });
  }

  #toDeviceX(v) {
    if (!this.device?.maxX || !this.deviceW) return Math.round(v);
    return Math.round((v / this.device.maxX) * this.deviceW);
  }

  #toDeviceY(v) {
    if (!this.device?.maxY || !this.deviceH) return Math.round(v);
    return Math.round((v / this.device.maxY) * this.deviceH);
  }

  #emitEvent(ev) {
    // 去抖：200ms 内相同动作+坐标不重复上报
    const key = `${ev.action}:${ev.x},${ev.y},${ev.x2},${ev.y2}`;
    const now = Date.now();
    if (this._lastKey === key && now - this.lastEmitAt < 200) return;

    // 限流：设备上连续触摸（比如有人一直滑地图）会刷屏，
    // 每秒最多上报 MAX_PER_SEC 条，超出的丢掉并记数，安静下来后补一条汇总。
    this._winStart = this._winStart || now;
    this._winCount = this._winCount || 0;
    if (now - this._winStart >= 1000) {
      if (this._winDropped > 0) {
        this._winDropped = 0;
      }
      this._winStart = now;
      this._winCount = 0;
    }
    if (this._winCount >= DeviceTouchMonitor.MAX_PER_SEC) {
      this._winDropped = (this._winDropped || 0) + 1;
      return;
    }
    this._winCount += 1;

    this._lastKey = key;
    this.lastEmitAt = now;
    this.emit('touch', ev);
  }
}

DeviceTouchMonitor.MAX_PER_SEC = 6;

const monitors = new Map();

export async function getTouchMonitor(serial, opts = {}) {
  let m = monitors.get(serial);
  if (!m) {
    m = new DeviceTouchMonitor(serial, opts);
    monitors.set(serial, m);
  }
  if (opts.deviceW) m.deviceW = opts.deviceW;
  if (opts.deviceH) m.deviceH = opts.deviceH;
  return m;
}

export function stopTouchMonitor(serial) {
  const m = monitors.get(serial);
  if (!m) return;
  m.stop();
  monitors.delete(serial);
}

export function touchMonitorSnapshot() {
  return [...monitors.values()].map((m) => ({
    serial: m.serial,
    running: m.running,
    device: m.device,
  }));
}
