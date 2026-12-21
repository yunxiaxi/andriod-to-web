/**
 * 快速切换画面下的稳定性测试（复现「频繁切换就花屏」）。
 *
 * 做法：用 CDP 打开真实页面（GPU），同时在设备上快速切前台应用（HOME / 最近任务 / 启动应用），
 * 然后读页面里的解码计数：
 *   decodeErrors      解码器报错次数（花屏的主要信号）
 *   needKeyCount      因积压而重同步的次数
 *   staleStreamDropped 丢掉旧流残留包的次数
 * 并检查画面是否仍在正常刷新。
 *
 *   node tests/switch-stress.mjs [serial] [轮数]
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const SERIAL = process.argv[2] || 'd87c5cf2';
const ROUNDS = Number(process.argv[3] || 12);
const URL_TARGET = 'http://127.0.0.1:7788/';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9700 + Math.floor(Math.random() * 200);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile('adb', ['-s', SERIAL, ...args], { timeout, encoding: 'buffer' }, (err, stdout) => {
      resolve(err ? '' : (stdout || Buffer.alloc(0)).toString('utf8'));
    });
  });
}

function wsConnect(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port), u.hostname);
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let ready = false;
    const pending = new Map();
    let id = 0;

    const frame = (text) => {
      const payload = Buffer.from(text, 'utf8');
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
      return Buffer.concat([header, mask, Buffer.from(payload.map((v, i) => v ^ mask[i & 3]))]);
    };

    const api = {
      send(method, params = {}) {
        const msgId = ++id;
        socket.write(frame(JSON.stringify({ id: msgId, method, params })));
        return new Promise((res, rej) => {
          pending.set(msgId, { res, rej });
          setTimeout(() => rej(new Error('CDP 超时: ' + method)), 20000);
        });
      },
      close() {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      },
    };

    const parse = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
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
        if (opcode !== 1) continue;
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.id && pending.has(msg.id)) {
            const { res, rej } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) rej(new Error(JSON.stringify(msg.error)));
            else res(msg.result);
          }
        } catch {
          /* ignore */
        }
      }
    };

    socket.on('connect', () => {
      socket.write(
        [
          `GET ${u.pathname}${u.search} HTTP/1.1`,
          `Host: ${u.hostname}:${u.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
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
        resolve(api);
      }
      parse();
    });

    socket.on('error', reject);
  });
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-stress-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1500,1000',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
try {
  let targets = null;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      targets = await r.json();
      if (targets.some((t) => t.type === 'page')) break;
    } catch {
      /* 继续等 */
    }
    await sleep(250);
  }
  const page = targets.find((t) => t.type === 'page');
  ws = await wsConnect(page.webSocketDebuggerUrl);
  await ws.send('Runtime.enable');
  await ws.send('Page.enable');
  await ws.send('Page.navigate', { url: URL_TARGET });

  // 等画面出来
  for (let i = 0; i < 90; i++) {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');return c&&c.width>0&&c.classList.contains('visible');})()`,
      returnByValue: true,
    });
    if (r.result?.value) break;
    await sleep(400);
  }
  await sleep(1500);

  const readCounters = async () => {
    const r = await ws.send('Runtime.evaluate', {
      expression: `JSON.stringify((()=>{const v=window.__video||{};return {decodeErrors: v.decodeErrors||0, needKeyCount: v.needKeyCount||0, stale: v.staleStreamDropped||0, dropped: v.dropped||0, streamId: v.streamId||0, frames: v.totalFrames||0, draws: v.drawCount||0, pushes: v.pushCount||0, keys: v.keySeenCount||0, seenKey: !!v.seenKey, needKey: !!v.needKey, keyReqErr: v.keyRequiredErrors||0, hardResets: v.needKeyHardResets||0, params: (v.pendingParamSets||[]).length};})())`,
      returnByValue: true,
    });
    return JSON.parse(r.result?.value || '{}');
  };

  const before = await readCounters();
  console.log('切换前：', JSON.stringify(before));

  // 快速切换前台应用，制造大量画面变化
  const apps = await adb(['shell', 'pm', 'list', 'packages', '-3']);
  const pkgs = apps
    .split('\n')
    .map((l) => l.replace('package:', '').trim())
    .filter(Boolean)
    .slice(0, 6);
  console.log('用于切换的包：', pkgs.join(', ') || '(无第三方应用，改用系统操作)');

  for (let i = 0; i < ROUNDS; i++) {
    if (pkgs.length) {
      const pkg = pkgs[i % pkgs.length];
      await adb(['shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`]);
      await sleep(350);
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_APP_SWITCH']);
      await sleep(250);
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
    } else {
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_APP_SWITCH']);
      await sleep(200);
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
    }
    await sleep(350);
  }

  // 切换完再制造一段持续滑动：静止画面本来就不出帧，不能据此判断卡死
  const mid = await readCounters();
  for (let i = 0; i < 10; i++) {
    await adb(['shell', 'input', 'swipe', '1280', '1100', '1280', '400', '120']);
    await sleep(120);
    await adb(['shell', 'input', 'swipe', '1280', '400', '1280', '1100', '120']);
    await sleep(120);
  }

  await sleep(1500);
  const after = await readCounters();
  console.log('切换后：', JSON.stringify(after));

  if (after.frames <= before.frames) {
    const tail = await ws.send('Runtime.evaluate', {
      expression: `JSON.stringify({app:[...document.getElementById('logApp').children].map(l=>l.innerText.replace(/\\n/g,' ')).slice(-8)})`,
      returnByValue: true,
    });
    console.log('卡住时的应用日志：', tail.result?.value);
  }

  check(
    '快速切换后没有解码错误',
    after.decodeErrors === before.decodeErrors,
    `decodeErrors ${before.decodeErrors} → ${after.decodeErrors}`,
  );
  check(
    '切换后仍能继续出帧（滑动期间）',
    after.frames > mid.frames,
    `已解码帧 ${mid.frames} → ${after.frames}`,
  );
  check(
    '画面一直在工作（全程有出帧）',
    after.frames > 0,
    `累计解码 ${after.frames} 帧，重建解码器 ${after.hardResets} 次`,
  );
  console.log(
    `统计：重同步 ${after.needKeyCount} 次，丢旧流包 ${after.stale} 个，丢帧 ${after.dropped} 个，当前 streamId=${after.streamId}`,
  );

  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  chrome.kill();
  await sleep(400);
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
}
