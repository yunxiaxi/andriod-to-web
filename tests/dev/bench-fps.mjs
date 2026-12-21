/**
 * 多档帧率实测：同一台设备依次用不同 max_fps 起流，边滚动边统计真实帧率。
 *
 *   node tests/bench-fps.mjs 30 60 90
 *
 * 注意：设备面板刷新率是硬上限（本机 60Hz），超过它的 max_fps 只会被封顶，
 * 不会真的产出更多帧 —— 这个脚本就是用来看清这条线的。
 */
import { VideoStream } from '../../server/video.js';
import { adbExec } from '../../server/adb.js';

const SERIAL = process.env.SERIAL || 'R3263H029920';
const targets = process.argv.slice(2).map(Number).filter((n) => n > 0);
if (!targets.length) targets.push(30, 60, 90);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 先把界面切到可滚动的设置列表
await adbExec(SERIAL, 'am start -a android.settings.SETTINGS', { timeout: 20000 }).catch(() => {});
await sleep(2500);

const results = [];

for (const fps of targets) {
  // 用独立 scid → 设备端独立抽象 socket，避免和正在运行的网页流抢同一个 socket
  const scid = 0x1000 + Math.floor(Math.random() * 0x8000);
  const stream = new VideoStream(SERIAL, {
    maxSize: 1080,
    maxFps: fps,
    bitRate: fps <= 30 ? 4e6 : fps <= 60 ? 8e6 : 12e6,
    scid,
  });

  let frames = 0;
  let bytes = 0;
  const stamps = [];
  const fake = {
    sendJson: () => {},
    sendBinary: (b) => {
      frames++;
      bytes += b.length;
      stamps.push(Date.now());
    },
    on: () => {},
  };

  let err = null;
  stream.on('error', (e) => {
    err = e.message;
  });
  stream.subscribe(fake, { width: 1080, fps });

  // 等出流
  const t0 = Date.now();
  while (!stream.width && Date.now() - t0 < 20000 && !err) await sleep(200);
  if (err) {
    results.push({ fps, actual: 0, err });
    console.log(`[${fps}fps] 启动失败: ${err}`);
    stream.stop('bench');
    await sleep(1500);
    continue;
  }

  // 预热：让 GOP / 缓存稳定
  await sleep(1200);
  frames = 0;
  bytes = 0;
  stamps.length = 0;

  // 持续滚动制造画面变化
  let stop = false;
  const scroll = (async () => {
    while (!stop) {
      await adbExec(SERIAL, 'input swipe 960 800 960 300 120', { timeout: 15000 }).catch(() => {});
      await sleep(50);
      await adbExec(SERIAL, 'input swipe 960 300 960 800 120', { timeout: 15000 }).catch(() => {});
      await sleep(50);
    }
  })();

  await sleep(8000);
  stop = true;
  await scroll;

  const span = stamps.length > 1 ? (stamps[stamps.length - 1] - stamps[0]) / 1000 : 0;
  const actual = span > 0 ? (frames - 1) / span : 0;
  const mbps = span > 0 ? (bytes * 8) / 1e6 / span : 0;

  results.push({ fps, actual, mbps, span });
  console.log(
    `[目标 ${String(fps).padStart(3)}fps] 实测 ${actual.toFixed(1).padStart(5)} fps, ` +
      `${mbps.toFixed(2)} Mbps, ${(bytes / Math.max(1, frames) / 1024).toFixed(1)} KB/帧, ` +
      `编码 ${stream.width}x${stream.height}`,
  );

  stream.stop('bench');
  await sleep(2500); // 等设备端 encoder 释放，避免下一轮抢不到
}

console.log('\n目标 → 实测');
for (const r of results) {
  console.log(`  ${String(r.fps).padStart(3)} fps → ${r.actual ? r.actual.toFixed(1) + ' fps' : '失败'}${r.err ? ' (' + r.err + ')' : ''}`);
}

process.exit(0);
