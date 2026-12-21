/**
 * 花屏回归验证：一边快速切换画面，一边在切换过程中截图，
 * 肉眼/像素层面确认画面完整（不出现块状错乱）。
 *
 *   node tests/artifact-shot.mjs [serial] [输出目录]
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const SERIAL = process.argv[2] || 'd87c5cf2';
const OUT_DIR = process.argv[3] || 'docs';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9900 + Math.floor(Math.random() * 90);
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

fs.mkdirSync(OUT_DIR, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-art-'));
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
      /* wait */
    }
    await sleep(250);
  }
  const page = targets.find((t) => t.type === 'page');
  ws = await wsConnect(page.webSocketDebuggerUrl);
  await ws.send('Runtime.enable');
  await ws.send('Page.enable');
  await ws.send('Page.navigate', { url: 'http://127.0.0.1:7788/' });

  for (let i = 0; i < 90; i++) {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');return c&&c.width>0&&c.classList.contains('visible');})()`,
      returnByValue: true,
    });
    if (r.result?.value) break;
    await sleep(400);
  }
  await sleep(1200);

  // 快速切换 + 滑动，制造压力
  const switcher = (async () => {
    for (let i = 0; i < 12; i++) {
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_APP_SWITCH']);
      await sleep(200);
      await adb(['shell', 'input', 'swipe', '1280', '1000', '1280', '450', '120']);
      await sleep(150);
      await adb(['shell', 'input', 'swipe', '1280', '450', '1280', '1000', '120']);
      await sleep(150);
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      await sleep(200);
    }
  })();

  // 压力过程中连拍 3 张
  const shots = [];
  for (let i = 0; i < 3; i++) {
    await sleep(1200);
    const shot = await ws.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT_DIR, `artifact-${i + 1}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    shots.push(file);
    console.log('已截图:', file);
  }

  await switcher;

  const st = await ws.send('Runtime.evaluate', {
    expression: `JSON.stringify((()=>{const v=window.__video||{};return {frames:v.totalFrames||0, decodeErrors:v.decodeErrors||0, hardResets:v.needKeyHardResets||0, useAvcc:!!v.useAvcc};})())`,
    returnByValue: true,
  });
  console.log('结束时状态:', st.result?.value);
  process.exitCode = 0;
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
}
