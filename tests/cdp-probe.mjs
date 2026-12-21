/**
 * 用 CDP 驱动 headless Chrome（真实时间等待，不用 virtual-time），
 * 用来验证 WebCodecs 解码这类「必须等真实数据流」的场景。
 *
 *   node tests/cdp-probe.mjs <url> [waitMs] [selector]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:7788/__codec-test.html';
const WAIT_MS = Number(process.argv[3] || 25000);
const SELECTOR = process.argv[4] || '#out';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9333 + Math.floor(Math.random() * 200);

function wsConnect(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port), u.hostname);
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    const pending = new Map();
    let id = 0;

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

    function frame(text) {
      const payload = Buffer.from(text, 'utf8');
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
      return Buffer.concat([header, mask, masked]);
    }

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
      if (!api.ready) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString();
        if (!/101/.test(head.split('\r\n')[0])) {
          return reject(new Error('CDP 握手失败: ' + head.split('\r\n')[0]));
        }
        api.ready = true;
        buf = buf.subarray(idx + 4);
        resolve(api);
      }
      parse();
    });

    function parse() {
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
    }

    socket.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-prof-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    // 不用 --disable-gpu：纯软解 1080p60 会积压解码队列，测出的延迟偏高失真
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1400,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
try {
  // 等 DevTools 端口就绪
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
  if (!page) throw new Error('Chrome DevTools 没有暴露 page target');

  ws = await wsConnect(page.webSocketDebuggerUrl);
  await ws.send('Runtime.enable');
  await ws.send('Page.enable');
  await ws.send('Page.navigate', { url: URL_TARGET });
  console.log(`已打开 ${URL_TARGET}，真实等待 ${WAIT_MS}ms…`);
  await sleep(WAIT_MS);

  // SELECTOR 以 js: 开头时直接当表达式求值，否则当 CSS 选择器取 textContent
  const expression = SELECTOR.startsWith('js:')
    ? SELECTOR.slice(3)
    : `document.querySelector(${JSON.stringify(SELECTOR)})?.textContent || '(空)'`;
  const res = await ws.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  console.log('---- 页面内容 ----');
  console.log(res.result?.value ?? '(拿不到)');
  const errs = await ws.send('Runtime.evaluate', {
    expression: `window.__errors ? JSON.stringify(window.__errors) : ''`,
    returnByValue: true,
  });
  if (errs.result?.value) console.log('页面错误:', errs.result.value);
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  try {
    chrome.kill();
  } catch {
    /* ignore */
  }
  await sleep(500);
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
