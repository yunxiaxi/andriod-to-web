/**
 * 端到端自测：设备列表 / 帧流 / 输入注入。
 * 用最小 WebSocket 客户端（不引第三方库），验证服务端的 ws.js 与浏览器同一条路径。
 *
 *   node tests/e2e.mjs [serial]
 */
import net from 'node:net';
import crypto from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const SERIAL = process.argv[2] || process.env.SERIAL || '';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function getJson(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, body: await r.json() };
}

// ---------------- 最小 WebSocket 客户端 ----------------
class MiniWsClient {
  constructor(url) {
    const u = new URL(url);
    this.host = u.hostname;
    this.port = Number(u.port || 80);
    this.path = u.pathname + u.search;
    this.buf = Buffer.alloc(0);
    this.handshaked = false;
    this.frames = [];
    this.messages = [];
    this.frameBytes = 0;
    this.firstFrameAt = 0;
    this.lastFrameAt = 0;
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      this.socket = net.connect(this.port, this.host);
      const key = crypto.randomBytes(16).toString('base64');
      const timer = setTimeout(() => reject(new Error('WS 握手超时')), timeoutMs);

      this.socket.on('connect', () => {
        this.socket.write(
          [
            `GET ${this.path} HTTP/1.1`,
            `Host: ${this.host}:${this.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n'),
        );
      });

      this.socket.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);

        if (!this.handshaked) {
          const idx = this.buf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const head = this.buf.subarray(0, idx).toString();
          if (!/101/.test(head.split('\r\n')[0])) {
            clearTimeout(timer);
            return reject(new Error(`握手失败：${head.split('\r\n')[0]}`));
          }
          this.handshaked = true;
          this.buf = this.buf.subarray(idx + 4);
          clearTimeout(timer);
          resolve(this);
        }
        this.#parse();
      });

      this.socket.on('error', (e) => reject(e));
    });
  }

  #parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;

      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload.map((v, i) => v ^ mask[i & 3]));
      }
      this.buf = this.buf.subarray(off + maskLen + len);

      if (opcode === 0x1) {
        try {
          this.messages.push(JSON.parse(payload.toString('utf8')));
        } catch {
          this.messages.push({ raw: payload.toString('utf8') });
        }
      } else if (opcode === 0x2) {
        const now = Date.now();
        if (!this.firstFrameAt) this.firstFrameAt = now;
        this.lastFrameAt = now;
        this.frameBytes += payload.length;
        this.frames.push(payload);
      } else if (opcode === 0x8) {
        this.socket.end();
      }
    }
  }

  send(obj) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | payload.length;
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    header[0] = 0x81;
    const masked = Buffer.from(payload.map((v, i) => v ^ mask[i & 3]));
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  waitFor(predicate, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        const hit = this.messages.find(predicate);
        if (hit) return resolve(hit);
        if (Date.now() - started > timeoutMs) return reject(new Error('等待消息超时'));
        setTimeout(tick, 80);
      };
      tick();
    });
  }

  close() {
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

// ---------------- 主流程 ----------------
const health = await getJson('/api/health');
check('GET /api/health', health.status === 200 && health.body.ok === true, `adb ${health.body.adbVersion}`);

const devs = await getJson('/api/devices');
const list = devs.body.devices || [];
const target = SERIAL || list.find((d) => d.online)?.serial || '';
check('GET /api/devices 有在线设备', list.some((d) => d.online), `在线 ${list.filter((d) => d.online).length} 个 / 共 ${list.length}`);
check('设备序列号可用', target.length >= 6 && !/\s/.test(target), target);

if (!target) {
  console.log('\n没有可用设备，跳过帧流与输入测试');
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

const info = await getJson(`/api/devices/${encodeURIComponent(target)}/info`);
check(
  'GET /api/devices/:serial/info',
  info.body.ok && info.body.info.width > 0,
  `${info.body.info.model} ${info.body.info.width}x${info.body.info.height} Android ${info.body.info.android}`,
);

// 单帧快照
const snapStart = Date.now();
const snap = await fetch(`${BASE}/api/devices/${encodeURIComponent(target)}/snapshot?width=720`);
const snapBuf = Buffer.from(await snap.arrayBuffer());
const pngMagic = snapBuf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
check(
  'GET snapshot 返回合法 PNG',
  snap.status === 200 && pngMagic && snapBuf.length > 5000,
  `${snapBuf.length} bytes / ${Date.now() - snapStart}ms / ${snap.headers.get('x-frame-width')}x${snap.headers.get('x-frame-height')}`,
);

// 帧流
const ws = new MiniWsClient(`${BASE.replace('http', 'ws')}/ws?serial=${encodeURIComponent(target)}&width=720&fps=5`);
await ws.connect();
console.log('WS 已连接，等待帧…');

const hello = await ws.waitFor((m) => m.type === 'hello');
check('WS 握手消息 hello', hello.serial === target);

await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('10 秒内没收到帧')), 10000);
  const tick = setInterval(() => {
    if (ws.frames.length >= 3) {
      clearInterval(tick);
      clearTimeout(t);
      resolve();
    }
  }, 100);
});

const elapsed = (ws.lastFrameAt - ws.firstFrameAt) / 1000;
const fps = elapsed > 0 ? (ws.frames.length - 1) / elapsed : 0;
check(
  'WS 收到至少 3 帧 PNG',
  ws.frames.every((f) => f.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'),
  `${ws.frames.length} 帧, 实测 ${fps.toFixed(1)} fps, 平均 ${(ws.frameBytes / ws.frames.length / 1024).toFixed(0)} KB/帧`,
);

const statsMsg = ws.messages.filter((m) => m.type === 'stats').pop();
check('WS 收到统计消息', !!statsMsg, statsMsg ? `抓帧 ${statsMsg.captureMs}ms / 编码 ${statsMsg.encodeMs}ms` : '');

// 输入：按键
ws.messages.length = 0;
ws.send({ type: 'input', id: 1, payload: { action: 'key', name: 'home' } });
const ack = await ws.waitFor((m) => m.type === 'input-ack' && m.id === 1, 12000).catch(() => null);
check('WS 输入 key(go home) 成功', !!ack && ack.result?.keycode === 'KEYCODE_HOME', ack ? ack.result.keycode : '无回执');

// 输入：点击屏幕中心
ws.messages.length = 0;
const tapX = Math.round(Number(info.body.info.width) / 2);
const tapY = Math.round(Number(info.body.info.height) / 2);
ws.send({ type: 'input', id: 2, payload: { action: 'tap', x: tapX, y: tapY } });
const ack2 = await ws.waitFor((m) => m.type === 'input-ack' && m.id === 2, 12000).catch(() => null);
check('WS 输入 tap 成功', !!ack2 && ack2.result?.action === 'tap', ack2 ? `${ack2.result.x},${ack2.result.y}` : '无回执');

// 防抖：非法动作要被拒绝且不崩
ws.messages.length = 0;
ws.send({ type: 'input', id: 3, payload: { action: 'nope' } });
const errMsg = await ws.waitFor((m) => m.type === 'input-error' && m.id === 3, 8000).catch(() => null);
check('非法动作返回 input-error', !!errMsg && errMsg.kind === 'bad-request', errMsg?.message || '');

ws.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
