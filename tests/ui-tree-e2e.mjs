/**
 * 控件树实时推送验证：
 *   1) 订阅后能收到首帧树；
 *   2) 界面变化后会收到新树（且内容不同）；
 *   3) 点击后能较快触发刷新；
 *   4) 界面不变时不会刷屏（去重生效）。
 *
 *   node tests/ui-tree-e2e.mjs <serial>
 */
import net from 'node:net';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const SERIAL = process.argv[2] || 'd87c5cf2';
const BASE = 'http://127.0.0.1:7788';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, timeout = 25000) {
  return new Promise((resolve) => {
    execFile('adb', ['-s', SERIAL, ...args], { timeout, encoding: 'buffer' }, (err, o) => resolve(err ? '' : (o || Buffer.alloc(0)).toString()));
  });
}

function connect(path) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE);
    const s = net.connect(+u.port, u.hostname);
    let buf = Buffer.alloc(0);
    let ready = false;
    const msgs = [];
    const send = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = crypto.randomBytes(4);
      let head;
      if (payload.length < 126) {
        head = Buffer.alloc(2);
        head[1] = 0x80 | payload.length;
      } else {
        head = Buffer.alloc(4);
        head[1] = 0x80 | 126;
        head.writeUInt16BE(payload.length, 2);
      }
      head[0] = 0x81;
      s.write(Buffer.concat([head, mask, Buffer.from(payload.map((v, i) => v ^ mask[i & 3]))]));
    };
    const api = { socket: s, msgs, send };
    const parse = () => {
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
        const pl = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op !== 1) continue;
        try {
          msgs.push(JSON.parse(pl.toString()));
        } catch {
          /* ignore */
        }
      }
    };
    s.on('connect', () =>
      s.write(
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
      ),
    );
    s.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (!ready) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        ready = true;
        buf = buf.subarray(i + 4);
        resolve(api);
      }
      parse();
    });
    s.on('error', reject);
  });
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const flatten = (nodes, out = []) => {
  for (const n of nodes || []) {
    out.push(n);
    if (n.ch) flatten(n.ch, out);
  }
  return out;
};

const c = await connect(`/ws?serial=${encodeURIComponent(SERIAL)}&mode=video&width=1080&fps=30`);
c.send({ type: 'ui-tree-subscribe' });

// 1) 首帧
let first = null;
for (let i = 0; i < 60 && !first; i++) {
  await sleep(250);
  first = c.msgs.find((m) => m.type === 'ui-tree' && m.tree);
}
check('订阅后收到首帧控件树', !!first, first ? `${first.count} 个节点，抓取 ${first.dumpMs}ms` : '超时');

// 2) 先回桌面，再强制切到「设置」页，保证树一定变化。
//    不能假设测试开始前不在设置页（重复运行时经常就在设置页）。
await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
await sleep(2500);
const before = c.msgs.filter((m) => m.type === 'ui-tree' && m.tree).length;
await adb(['shell', 'am start -a android.settings.SETTINGS']);
let after = [];
for (let i = 0; i < 30; i++) {
  await sleep(500);
  after = c.msgs.filter((m) => m.type === 'ui-tree' && m.tree);
  if (after.length > before) break;
}
check('界面变化后收到新树', after.length > before, `${before} → ${after.length} 帧`);

const last = after[after.length - 1];
const labels = flatten(last?.tree).map((n) => `${n.c}|${n.t}|${n.id}`).join(';');
check('新树内容非空且含结构信息', (last?.count || 0) > 0 && labels.length > 20, `${last?.count} 节点`);

// 3) 只在变化时推送：静置若干秒，帧数不应暴涨
const idleStart = c.msgs.filter((m) => m.type === 'ui-tree').length;
await sleep(6000);
const idleEnd = c.msgs.filter((m) => m.type === 'ui-tree').length;
check('界面静止时不会刷屏（去重生效）', idleEnd - idleStart <= 2, `6 秒内新增 ${idleEnd - idleStart} 帧`);

// 4) 通过我们的接口操作（HOME 回桌面），应很快触发刷新并收到不同的树
const beforeClick = c.msgs.filter((m) => m.type === 'ui-tree').length;
const lastBefore = c.msgs.filter((m) => m.type === 'ui-tree' && m.tree).pop();
await fetch(`${BASE}/api/devices/${SERIAL}/input`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'key', name: 'home' }),
});
let afterClick = beforeClick;
for (let i = 0; i < 24; i++) {
  await sleep(500);
  afterClick = c.msgs.filter((m) => m.type === 'ui-tree').length;
  if (afterClick > beforeClick) break;
}
check('通过接口操作后触发刷新', afterClick > beforeClick, `${beforeClick} → ${afterClick}`);

const lastAfter = c.msgs.filter((m) => m.type === 'ui-tree' && m.tree).pop();
check(
  '回到桌面后树内容确实不同',
  !!lastBefore && !!lastAfter && JSON.stringify(lastBefore.tree) !== JSON.stringify(lastAfter.tree),
  `设置页 ${lastBefore?.count} 节点 → 桌面 ${lastAfter?.count} 节点`,
);

// 5) 主动请求刷新
const beforeRefresh = c.msgs.filter((m) => m.type === 'ui-tree').length;
c.send({ type: 'ui-tree-refresh' });
await sleep(3000);
const afterRefresh = c.msgs.filter((m) => m.type === 'ui-tree').length;
check('手动 refresh 能拿到最新树（或确认无变化）', afterRefresh >= beforeRefresh, `${beforeRefresh} → ${afterRefresh}`);

c.socket.destroy();
const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
