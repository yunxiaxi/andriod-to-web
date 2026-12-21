/**
 * 测试用最小 CDP 浏览器驱动（真实 Chrome + GPU，不用 Playwright/Puppeteer）。
 *
 * 之前每个 CDP 测试都复制一份握手/启停代码，统一到这里：
 *   const page = await openPage('http://127.0.0.1:7788/');
 *   await page.evaluate('document.title');
 *   await page.click(x, y);
 *   await page.close();
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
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
          setTimeout(() => rej(new Error('CDP 超时: ' + method)), 25000);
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

export async function openPage(url, { port = 9700 + Math.floor(Math.random() * 250), windowSize = '1500,1000' } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-web-cdp-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      `--window-size=${windowSize}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let ws;
  try {
    let targets = null;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/list`);
        targets = await r.json();
        if (targets.some((t) => t.type === 'page')) break;
      } catch {
        /* Chrome 还没起来 */
      }
      await sleep(250);
    }
    const target = targets?.find((t) => t.type === 'page');
    if (!target) throw new Error('Chrome CDP 未就绪');
    ws = await connect(target.webSocketDebuggerUrl);
    await ws.send('Runtime.enable');
    await ws.send('Page.enable');
    await ws.send('Page.navigate', { url });

    return {
      send: ws.send,
      async evaluate(expression) {
        const r = await ws.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面执行异常');
        return r.result?.value;
      },
      async click(x, y, { holdMs = 70 } = {}) {
        await ws.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
        await sleep(holdMs);
        await ws.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
      },
      async screenshot(file) {
        const r = await ws.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      },
      async close() {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        chrome.kill();
        await sleep(300);
        try {
          fs.rmSync(profile, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      },
    };
  } catch (err) {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    chrome.kill();
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** 等视频画布开始出图 */
export async function waitForCanvas(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page.evaluate(
      `(()=>{const c=document.getElementById('screen');return !!(c&&c.width>0&&c.classList.contains('visible'));})()`,
    );
    if (ok) return true;
    await sleep(300);
  }
  return false;
}

export { sleep };
