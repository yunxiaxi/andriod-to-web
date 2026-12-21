/**
 * 用 CDP 发真实鼠标事件点画布，验证「点哪个就开哪个」。
 *
 *   node tests/click-e2e.mjs <url> <cssX> <cssY> [期望包名]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:7788/';
const CLICK_X = Number(process.argv[3] || 0);
const CLICK_Y = Number(process.argv[4] || 0);
const EXPECT = process.argv[5] || '';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9500 + Math.floor(Math.random() * 300);
const SERIAL = process.env.SERIAL || '98c153ee';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile('adb', ['-s', SERIAL, ...args], { timeout, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? '' : stdout || '');
    });
  });
}

async function foregroundApp() {
  const focus = await adb(['shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"']);
  const m = focus.match(/([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/);
  return m ? m[1] : '';
}

// ---- 极简 CDP 客户端（只要几个方法够用） ----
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
          setTimeout(() => rej(new Error('CDP 超时: ' + method)), 15000);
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-click-'));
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

  // 等画面真的出来（canvas 有尺寸且可见）
  for (let i = 0; i < 80; i++) {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');return c?{w:c.width,h:c.height,vis:c.classList.contains('visible')}:null;})()`,
      returnByValue: true,
    });
    const v = r.result?.value;
    if (v && v.w && v.vis) break;
    await sleep(400);
  }
  await sleep(1500);

  const before = await foregroundApp();

  // 目标用「设备坐标」表达；CSS 坐标 = rect.left + 设备坐标/设备分辨率 * 显示宽高
  const devRes = await (await fetch(`http://127.0.0.1:7788/api/devices/${SERIAL}/info`)).json();
  const devW = devRes.info.width;
  const devH = devRes.info.height;

  const rectRes = await ws.send('Runtime.evaluate', {
    expression: `(()=>{const c=document.getElementById('screen');const r=c.getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height,cw:c.width,ch:c.height};})()`,
    returnByValue: true,
  });
  const rect = rectRes.result?.value;
  const cssX = rect.left + (CLICK_X / devW) * rect.width;
  const cssY = rect.top + (CLICK_Y / devH) * rect.height;
  console.log(
    `点击前前台：${before || '(取不到)'}；设备坐标(${CLICK_X}, ${CLICK_Y})/[${devW}×${devH}] → 画布 CSS(${cssX.toFixed(0)}, ${cssY.toFixed(0)})，画布 ${rect.cw}×${rect.ch}`,
  );

  for (const type of ['mousePressed', 'mouseReleased']) {
    await ws.send('Input.dispatchMouseEvent', {
      type,
      x: cssX,
      y: cssY,
      button: 'left',
      clickCount: 1,
      buttons: type === 'mousePressed' ? 1 : 0,
    });
    await sleep(60);
  }

  await sleep(2500);
  const after = await foregroundApp();
  console.log(`点击后前台：${after || '(取不到)'}`);

  // 把页面上的操作日志打出来，看这次点击实际下发了什么坐标
  const logRes = await ws.send('Runtime.evaluate', {
    expression: `(document.getElementById('logOps')?.innerText || '').split('\\n').slice(-6).join(' | ')`,
    returnByValue: true,
  });
  console.log('操作日志尾部：', logRes.result?.value || '(空)');

  const infoRes = await ws.send('Runtime.evaluate', {
    expression: `(()=>{const c=document.getElementById('screen');return JSON.stringify({canvas:[c.width,c.height],deviceW:window.__dbgDevice||null});})()`,
    returnByValue: true,
  });
  console.log('画布信息：', infoRes.result?.value || '');

  const ok = after && after !== before && (!EXPECT || after.includes(EXPECT));
  console.log(`${ok ? 'PASS' : 'FAIL'}  画布点击命中了目标应用${EXPECT ? '（期望含 ' + EXPECT + '）' : ''}`);
  process.exitCode = ok ? 0 : 1;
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
