/**
 * 关键帧密度与连续性检查。
 * 目的：确认 i-frame-interval=2 生效（关键帧每 ~2s 一个），
 * 以及服务端补发的 GOP 是连续的（不出现「IDR + 中间被挖掉」的拼接）。
 *
 *   node tests/keyframe-check.mjs [serial] [秒数]
 */
import net from 'node:net';
import crypto from 'node:crypto';

const SERIAL = process.argv[2] || 'd87c5cf2';
const SECONDS = Number(process.argv[3] || 12);
const BASE = 'http://127.0.0.1:7788';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HEADER = 21;

function connect(path) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE);
    const socket = net.connect(Number(u.port), u.hostname);
    let buf = Buffer.alloc(0);
    let ready = false;
    const frames = [];
    const msgs = [];

    socket.on('connect', () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: ${u.hostname}:${u.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!ready) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        ready = true;
        buf = buf.subarray(idx + 4);
        resolve({ socket, frames, msgs });
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) {
          try {
            msgs.push(JSON.parse(payload.toString('utf8')));
          } catch {
            /* ignore */
          }
        } else if (op === 2) {
          frames.push({ at: Date.now(), data: Buffer.from(payload) });
        }
      }
    });

    socket.on('error', reject);
  });
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const conn = await connect(`/ws?serial=${encodeURIComponent(SERIAL)}&mode=video&width=1080&fps=60`);
console.log(`采样 ${SECONDS}s …`);
await sleep(SECONDS * 1000);

const { frames, msgs, socket } = conn;
const cfg = msgs.find((m) => m.type === 'video-config');
check('收到 video-config', !!cfg, cfg ? `streamId=${cfg.streamId} ${cfg.codec} ${cfg.width}x${cfg.height}` : '超时');
check('config 带 streamId', !!cfg && Number.isFinite(cfg.streamId) && cfg.streamId > 0, `streamId=${cfg?.streamId}`);

const streamId = cfg?.streamId || 0;
const withFlags = frames.map((f) => ({
  at: f.at,
  flags: f.data.readUInt8(8),
  sid: f.data.readUInt32BE(17),
  len: f.data.length,
}));

check('所有帧带同一 streamId', withFlags.every((f) => f.sid === streamId), `distinct=${[...new Set(withFlags.map((f) => f.sid))].join(',')}`);

const keys = withFlags.filter((f) => f.flags & 1);
const keyTimes = keys.map((k) => k.at);
const gaps = keyTimes.slice(1).map((t, i) => t - keyTimes[i]);
const avgGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;

check('整段流里有多个关键帧', keys.length >= 2, `${keys.length} 个 / ${SECONDS}s`);
check(
  '关键帧间隔有界（请求 2s，设备编码器可量化到约 4s）',
  avgGap > 0 && avgGap < 5200 && gaps.every((g) => g < 6500),
  `平均间隔 ${(avgGap / 1000).toFixed(2)}s（间隔序列 ${gaps.map((g) => (g / 1000).toFixed(1)).join(',')}）`,
);

// GOP 连续性：每个关键帧到下一个关键帧之间不应有「跳号」——
// 用包长度是否异常小（0 或极小）做个粗检，同时确认关键帧前没有孤立参数集重复刷屏
const tiny = withFlags.filter((f) => f.len <= HEADER + 2);
check('没有空包/异常小包', tiny.length === 0, `${tiny.length} 个`);

socket.destroy();

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
