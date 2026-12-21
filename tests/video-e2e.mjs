/**
 * 视频通道自测：验证 scrcpy H.264 流真正跑起来，并测实际帧率。
 *   node tests/video-e2e.mjs [serial]
 */
import net from 'node:net';
import crypto from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const SERIAL = process.argv[2] || process.env.SERIAL || '';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

class MiniWs {
  constructor(url) {
    const u = new URL(url);
    this.host = u.hostname;
    this.port = Number(u.port || 80);
    this.path = u.pathname + u.search;
    this.buf = Buffer.alloc(0);
    this.handshaked = false;
    this.bin = [];
    this.msgs = [];
  }
  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      this.socket = net.connect(this.port, this.host);
      const timer = setTimeout(() => reject(new Error('WS 握手超时')), timeoutMs);
      this.socket.on('connect', () => {
        this.socket.write(
          [
            `GET ${this.path} HTTP/1.1`,
            `Host: ${this.host}:${this.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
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
          const status = this.buf.subarray(0, idx).toString().split('\r\n')[0];
          if (!/101/.test(status)) {
            clearTimeout(timer);
            return reject(new Error(`握手失败：${status}`));
          }
          this.handshaked = true;
          this.buf = this.buf.subarray(idx + 4);
          clearTimeout(timer);
          resolve(this);
        }
        this.#parse();
      });
      this.socket.on('error', reject);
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
          this.msgs.push(JSON.parse(payload.toString('utf8')));
        } catch {
          /* ignore */
        }
      } else if (opcode === 0x2) {
        this.bin.push({ at: Date.now(), data: payload });
        // 边收边判：参数集通常只在预热期出现一次，不能等后面再翻缓冲区
        if (!this.sawSps || !this.sawKey) {
          const types = new Set();
          for (let i = 21; i + 4 < payload.length; i++) {
            if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
              types.add(payload[i + 3] & 0x1f);
            } else if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 0 && payload[i + 3] === 1) {
              types.add(payload[i + 4] & 0x1f);
            }
          }
          if (types.has(7)) this.sawSps = true;
          if (types.has(5)) this.sawKey = true;
          // 协议层的关键帧标记（flags bit0）也算
          if (payload.length > 8 && (payload.readUInt8(8) & 1) === 1) this.sawKey = true;
        }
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
    } else {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    }
    header[0] = 0x81;
    const masked = Buffer.from(payload.map((v, i) => v ^ mask[i & 3]));
    this.socket.write(Buffer.concat([header, mask, masked]));
  }
  close() {
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

const devs = await (await fetch(`${BASE}/api/devices`)).json();
const target = SERIAL || devs.devices.find((d) => d.online)?.serial;
if (!target) {
  console.log('没有在线设备');
  process.exit(1);
}

const ws = new MiniWs(`${BASE.replace('http', 'ws')}/ws?serial=${encodeURIComponent(target)}&mode=video&width=1280&fps=30`);
await ws.connect();
console.log('已连接视频通道，等待首个 config…');

const deadline = Date.now() + 20000;
let cfg = null;
while (Date.now() < deadline && !cfg) {
  cfg = ws.msgs.find((m) => m.type === 'video-config');
  if (!cfg) await new Promise((r) => setTimeout(r, 100));
}

const errMsg = ws.msgs.find((m) => m.type === 'video-error');
check('收到 video-config', !!cfg, cfg ? `${cfg.codec} ${cfg.width}×${cfg.height}` : errMsg?.message || '超时');
if (!cfg) {
  console.log('后续跳过量测');
  ws.close();
  process.exit(1);
}

check('codec 字符串是 avc1.x', /^avc1\.[0-9A-F]{6}$/i.test(cfg.codec), cfg.codec);

// 注意：scrcpy 只在画面变化时编码新帧（省带宽），所以静止屏幕测出来接近 0fps。
// 这里制造持续滑动，才是真实使用场景下的帧率。
// 另外：如果同时有别的页面连着且参数不同，服务端会重启流，测量窗口可能落在重启期间，
// 所以测完发现帧率偏低就再测一次。
async function measureOnce() {
  ws.bin.length = 0;
  const motion = (async () => {
    const until = Date.now() + 5200;
    while (Date.now() < until) {
      await fetch(`${BASE}/api/devices/${encodeURIComponent(target)}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'swipe', x1: 720, y1: 2400, x2: 720, y2: 900, duration: 150 }),
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 80));
      await fetch(`${BASE}/api/devices/${encodeURIComponent(target)}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'swipe', x1: 720, y1: 900, x2: 720, y2: 2400, duration: 150 }),
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 80));
    }
  })();

  await new Promise((r) => setTimeout(r, 5000));
  await motion;

  const pkts = ws.bin;
  const warmupMs = 1500;
  const startAt = pkts.length ? pkts[0].at + warmupMs : 0;
  const live = pkts.filter((p) => p.at >= startAt);
  const span = live.length > 1 ? (live[live.length - 1].at - live[0].at) / 1000 : 0;
  const fps = span > 0 ? (live.length - 1) / span : 0;
  const totalKB = live.reduce((a, p) => a + p.data.length, 0) / 1024;
  return { pkts, live, span, fps, totalKB };
}

let m = await measureOnce();
if (m.fps < 20) {
  console.log(`第一次测量只有 ${m.fps.toFixed(1)} fps（可能撞上流重启），再测一次…`);
  await new Promise((r) => setTimeout(r, 2500));
  m = await measureOnce();
}

const { pkts, live, span, fps, totalKB } = m;

check('收到视频包', pkts.length > 20, `${pkts.length} 包（含预热 ${pkts.length - live.length} 包）/ 有效窗口 ${span.toFixed(1)}s`);
check('实测帧率 >= 20fps', fps >= 20, `${fps.toFixed(1)} fps`);
// 码率：以「我们请求的 video_bit_rate」为基准判断（VBR 会上下浮动，给 1.8 倍余量）
const mbps = (totalKB / span) * 8 / 1000;
const healthNow = await (await fetch(`${BASE}/api/health`)).json();
const streamNow = (healthNow.video || []).find((v) => v.serial === target) || {};
const requestedMbps = (streamNow.bitRate || 8_000_000) / 1e6;
const mbpsCap = Math.max(2, requestedMbps * 1.8);
check(
  '码率在请求值附近',
  mbps > 0.1 && mbps <= mbpsCap,
  `${mbps.toFixed(2)} Mbps（请求 ${requestedMbps.toFixed(1)}M，上限 ${mbpsCap.toFixed(1)}M）, 平均 ${(totalKB / Math.max(1, live.length)).toFixed(1)} KB/包`,
);

// 校验包头格式：pts(8) + flags(1) + sendMs(8) + annexb
const HEADER = 21;
const first = pkts[0].data;
const isAnnexb = (buf, off) => buf[off] === 0 && buf[off + 1] === 0 && (buf[off + 2] === 1 || (buf[off + 2] === 0 && buf[off + 3] === 1));
const firstBytesOk = first.length > HEADER + 8 && isAnnexb(first, HEADER);
check('包头为 pts+flags+sendMs+annexb', firstBytesOk, `head=${first.subarray(0, 22).toString('hex')}`);

// 关键帧：整条流里出现过 IDR 就算（有些设备静态画面下关键帧很稀疏，窗口内可能没有）
const keyCount = ws.sawKey ? 1 : 0;
check('流里有 IDR 关键帧', keyCount >= 1, ws.sawKey ? '出现过 IDR' : '整条流都没出现 IDR');

// 参数集：整条流里出现过 SPS(7) 就算（它通常随配置包在预热期发一次）
const hasSps = !!ws.sawSps;
check('流里带 SPS 参数集', hasSps);

// 输入注入在视频模式下也要通（设备高负载时 adb 命令偶尔慢，重试一次）
let inputOk = false;
for (let attempt = 1; attempt <= 2 && !inputOk; attempt++) {
  const before = ws.msgs.length;
  ws.send({ type: 'input', id: 90 + attempt, payload: { action: 'key', name: 'home' } });
  const deadline2 = Date.now() + 6000;
  while (Date.now() < deadline2) {
    if (ws.msgs.slice(before).some((m) => m.type === 'input-ack')) {
      inputOk = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
check('视频模式下仍可注入输入', inputOk);

// 服务端状态
const health = await (await fetch(`${BASE}/api/health`)).json();
const st = (health.video || [])[0];
check('服务端有视频流状态', !!st && st.state === 'streaming', st ? `${st.codec} ${st.width}×${st.height} pps=${st.pps} kbps=${st.kbps}` : '');

ws.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
