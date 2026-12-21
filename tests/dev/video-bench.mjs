/**
 * 动态场景帧率实测：一边让设备屏幕持续滚动，一边统计视频帧率。
 * 静态画面 scrcpy 不会重复编码（省带宽），必须制造变化才测得出真实上限。
 */
import { VideoStream } from '../../server/video.js';
import { adbExec } from '../../server/adb.js';

const SERIAL = process.argv[2] || 'R3263H029920';
const s = new VideoStream(SERIAL, { maxSize: 1280, maxFps: 30, bitRate: 4_000_000 });

let frames = 0;
let bytes = 0;
let keys = 0;
const stamps = [];

const fake = {
  sendJson: () => {},
  sendBinary: (b) => {
    frames++;
    bytes += b.length;
    stamps.push(Date.now());
    if (b.readUInt8(8) & 1) keys++;
  },
  on: () => {},
};

s.on('error', (e) => console.log('[error]', e.message));
s.on('header', () => console.log('[header]', s.width, 'x', s.height, 'codec', s.codecString));
s.subscribe(fake);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await wait(2500);

console.log('--- 静态画面 3s ---');
frames = 0;
stamps.length = 0;
await wait(3000);
console.log(`静态：${frames} 帧 → ${(frames / 3).toFixed(1)} fps`);

console.log('--- 制造滚动动画 8s ---');
frames = 0;
bytes = 0;
keys = 0;
stamps.length = 0;

// 当前屏幕内容由调用方准备（用会滚动的列表页面），这里只负责制造持续滚动。
await wait(300);

let stop = false;
let swipeCount = 0;
const perSec = [];
const ticker = setInterval(() => {
  perSec.push(frames);
}, 1000);

const scroll = (async () => {
  while (!stop) {
    await adbExec(SERIAL, 'input swipe 960 800 960 300 150', { timeout: 15000 }).catch(() => {});
    swipeCount++;
    await wait(80);
    await adbExec(SERIAL, 'input swipe 960 300 960 800 150', { timeout: 15000 }).catch(() => {});
    swipeCount++;
    await wait(80);
  }
})();

await wait(10000);
stop = true;
clearInterval(ticker);
await scroll;

const span = stamps.length > 1 ? (stamps[stamps.length - 1] - stamps[0]) / 1000 : 0;
const fps = span > 0 ? (stamps.length - 1) / span : 0;
const mbps = span > 0 ? ((bytes * 8) / 1e6 / span).toFixed(2) : '0';

console.log('每秒帧数：', perSec.join(', '));
console.log(`滑动发送次数：${swipeCount}`);
console.log(`动态：${frames} 帧 / ${span.toFixed(2)}s → ${fps.toFixed(1)} fps, ${mbps} Mbps, 关键帧 ${keys} 个`);
console.log(`包大小平均 ${(bytes / Math.max(1, frames) / 1024).toFixed(1)} KB`);
console.log('server log:', (s.childLog || '(empty)').trim().slice(-400));

// 两端对比
console.log('\n结论：', fps >= 25 ? '达到 30fps 量级 ✅' : `只有 ${fps.toFixed(1)} fps ❌`);

s.stop('bench');
process.exit(0);
