/**
 * 验证「持久 shell 通道」能否把每条 adb 命令的往返从 ~35ms 降到几毫秒。
 * 关键点：先 `stty -echo` 关掉 PTY 回显，否则命令文本会混进输出。
 */
import net from 'node:net';

const SERIAL = process.argv[2] || 'R3263H029920';

function encodeRequest(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from(b.length.toString(16).padStart(4, '0')), b]);
}

const socket = net.connect(5037, '127.0.0.1');
await new Promise((r) => socket.on('connect', r));
socket.write(encodeRequest(`host:transport:${SERIAL}`));
await new Promise((r) => socket.once('data', r));
socket.write(encodeRequest('shell:'));
const st = await new Promise((r) => socket.once('data', r));
console.log('shell:', st.subarray(0, 4).toString());

let buf = '';
socket.on('data', (d) => {
  buf += d.toString('utf8');
});

socket.write('stty -echo\n');
await new Promise((r) => setTimeout(r, 400));
buf = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(cmd, timeoutMs = 3000) {
  buf = '';
  const t0 = Date.now();
  socket.write(`${cmd}; echo "RC=$?"\n`);
  while (Date.now() - t0 < timeoutMs) {
    if (/RC=\d+/.test(buf)) break;
    await sleep(2);
  }
  const ms = Date.now() - t0;
  const m = buf.match(/RC=(\d+)/);
  const out = buf.replace(/RC=\d+[\s\S]*$/, '').trim();
  return { ms, rc: m ? Number(m[1]) : null, out };
}

const cases = [
  'echo hi',
  'getprop ro.product.model',
  'input keyevent KEYCODE_WAKEUP',
  'input tap 500 500',
  'input swipe 500 500 600 600 100',
];

for (const c of cases) {
  const r = await run(c);
  console.log(`${String(r.ms).padStart(4)}ms  rc=${r.rc}  ${c}  →  ${JSON.stringify(r.out.slice(0, 40))}`);
}

// 连发 10 次 tap，看平均
const t0 = Date.now();
for (let i = 0; i < 10; i++) await run('input tap 500 500');
console.log(`\n10 次 tap 平均 ${((Date.now() - t0) / 10).toFixed(1)}ms`);

socket.destroy();
process.exit(0);
