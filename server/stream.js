/**
 * 帧流中心：每台设备一个抓帧循环，向所有订阅者广播。
 *
 * 抓帧走「设备端 screencap + gzip -1」：
 *   1920×1080 一帧原始 8.3MB，直传约 600ms；设备侧 gzip -1 后 1.7MB / 约 330ms，
 *   Node 侧 gunzip 只要 15ms。这是不引入 scrcpy 时最划算的折中。
 *
 * 设计要点：
 * - 「上一帧返回后再 sleep」节流，不用 setInterval 堆积；
 * - 有订阅者才抓帧，无人订阅自动停；
 * - 抓帧失败不退出循环，广播结构化错误并降速重试。
 */
import zlib from 'node:zlib';
import { adbExec, AdbError } from './adb.js';
import { decodeRawScreencap, rawFrameToPng } from './png.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GZIP_MAGIC = (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** 每台设备缓存「是否支持 gzip」，避免每帧试错。 */
const gzipSupport = new Map();

async function captureRawWith(serial, useGzip, timeout) {
  const command = useGzip ? 'screencap | gzip -1' : 'screencap';
  const out = await adbExec(serial, command, { timeout });
  return { out, useGzip };
}

/** 抓一帧原始像素（自动在 gzip / 直传之间选择）。 */
export async function captureRaw(serial, timeout = 20000) {
  const known = gzipSupport.get(serial);
  let useGzip = known !== false;

  let out;
  if (useGzip) {
    out = await adbExec(serial, 'screencap | gzip -1', { timeout });
    if (!GZIP_MAGIC(out)) {
      // 设备没有 gzip，或管道被 sh 报错
      const text = out.toString('utf8');
      if (text.includes('gzip') && text.length < 500) {
        gzipSupport.set(serial, false);
        useGzip = false;
        out = await adbExec(serial, 'screencap', { timeout });
      }
    } else {
      gzipSupport.set(serial, true);
    }
  } else {
    out = await adbExec(serial, 'screencap', { timeout });
  }

  const raw = GZIP_MAGIC(out) ? zlib.gunzipSync(out) : out;
  return decodeRawScreencap(raw);
}

/** 抓一帧并转 PNG（截图接口与帧流共用）。 */
export async function capturePng(serial, targetWidth) {
  const raw = await captureRaw(serial);
  return rawFrameToPng(raw, targetWidth);
}

const MAX_FPS = 20;

export class FrameHub {
  constructor(serial) {
    this.serial = serial;
    this.subs = new Set();
    this.running = false;
    this.stats = { fps: 0, captureMs: 0, encodeMs: 0, bytes: 0, actualFps: 0 };
    this.failures = 0;
  }

  desiredWidth() {
    let w = 0;
    for (const s of this.subs) w = Math.max(w, s.streamWidth || 720);
    return w || 720;
  }

  desiredFps() {
    let f = 1;
    for (const s of this.subs) f = Math.max(f, s.streamFps || 3);
    return Math.min(MAX_FPS, f);
  }

  subscribe(conn, { width = 720, fps = 3 } = {}) {
    conn.streamWidth = width;
    conn.streamFps = fps;
    this.subs.add(conn);
    conn.on('close', () => {
      this.subs.delete(conn);
      if (this.subs.size === 0) this.running = false;
    });
    if (!this.running) {
      this.running = true;
      this.#loop().catch(() => {
        this.running = false;
      });
    }
  }

  #broadcastJson(obj) {
    const text = JSON.stringify(obj);
    for (const s of this.subs) s.sendText(text);
  }

  async #loop() {
    let lastTick = 0;
    while (this.running && this.subs.size > 0) {
      const startedAt = Date.now();
      const width = this.desiredWidth();
      const fps = this.desiredFps();

      try {
        const capStart = Date.now();
        const raw = await captureRaw(this.serial);
        const captureMs = Date.now() - capStart;

        const encStart = Date.now();
        const frame = rawFrameToPng(raw, width);
        const encodeMs = Date.now() - encStart;

        this.failures = 0;
        const now = Date.now();
        const actualFps = lastTick ? 1000 / Math.max(1, now - lastTick) : 0;
        lastTick = now;

        this.stats = {
          fps,
          actualFps: Number(actualFps.toFixed(1)),
          captureMs,
          encodeMs,
          bytes: frame.png.length,
          sourceWidth: raw.width,
          sourceHeight: raw.height,
        };

        if (frame.width !== this._lastW || frame.height !== this._lastH) {
          this._lastW = frame.width;
          this._lastH = frame.height;
          this.#broadcastJson({
            type: 'meta',
            serial: this.serial,
            frameWidth: frame.width,
            frameHeight: frame.height,
            sourceWidth: raw.width,
            sourceHeight: raw.height,
          });
        }

        for (const s of this.subs) s.sendBinary(frame.png);
        this.#broadcastJson({ type: 'stats', ...this.stats });
      } catch (err) {
        this.failures += 1;
        this.#broadcastJson({
          type: 'error',
          kind: err instanceof AdbError ? err.kind : 'capture-failed',
          message: err?.message || String(err),
          failures: this.failures,
        });
        await sleep(Math.min(3000, 300 * this.failures));
        continue;
      }

      const elapsed = Date.now() - startedAt;
      const target = Math.round(1000 / fps);
      if (elapsed < target) await sleep(target - elapsed);
    }
  }
}

const hubs = new Map();

export function getHub(serial) {
  let hub = hubs.get(serial);
  if (!hub) {
    hub = new FrameHub(serial);
    hubs.set(serial, hub);
  }
  return hub;
}

export function hubSnapshot() {
  return [...hubs.values()].map((h) => ({
    serial: h.serial,
    subscribers: h.subs.size,
    running: h.running,
    stats: h.stats,
    failures: h.failures,
  }));
}
