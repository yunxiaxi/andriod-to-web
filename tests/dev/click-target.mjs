/**
 * 网页点击落点验证：在设备「车辆设置」页上，从网页路径点击左侧导航「灯光」，
 * 看页面是否真的切过去（这是判断坐标映射对错的硬证据）。
 *
 *   node tests/click-target.mjs <serial> <frameX> <frameY> <标签>
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';

const SERIAL = process.argv[2] || 'd87c5cf2';
const FRAME_X = Number(process.argv[3]);
const FRAME_Y = Number(process.argv[4]);
const LABEL = process.argv[5] || 'target';
const BASE = 'http://127.0.0.1:7788';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cap(file) {
  return new Promise((resolve) => {
    execFile(
      'adb',
      ['-s', SERIAL, 'exec-out', 'screencap', '-p'],
      { timeout: 60000, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve(0);
        fs.writeFileSync(file, stdout);
        resolve(stdout.length);
      },
    );
  });
}

const info = await (await fetch(`${BASE}/api/devices/${SERIAL}/info`)).json();
const devW = info.info.width;
const devH = info.info.height;
const health = await (await fetch(`${BASE}/api/health`)).json();
const st = (health.video || [])[0] || {};

const devX = Math.round((FRAME_X / st.width) * devW);
const devY = Math.round((FRAME_Y / st.height) * devH);
console.log(`帧坐标 (${FRAME_X}, ${FRAME_Y}) → 设备坐标 (${devX}, ${devY})`);

await cap(`tests/before-${LABEL}.png`);
const r = await fetch(`${BASE}/api/devices/${SERIAL}/input`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'tap', x: devX, y: devY }),
});
console.log('tap 下发:', JSON.stringify(await r.json()).slice(0, 100));
await sleep(1500);
const bytes = await cap(`tests/after-${LABEL}.png`);
console.log(`截图已保存 tests/after-${LABEL}.png (${bytes} 字节)`);
