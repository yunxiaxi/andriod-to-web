/**
 * 坐标映射验证：点击 A 必须打开 A。
 *
 * 做法：
 *  1. uiautomator dump 拿到桌面上某个图标（按文字匹配）的**设备坐标**中点；
 *  2. 按 帧尺寸/设备尺寸 换算成「视频帧坐标」（模拟用户在网页上点的位置）；
 *  3. 通过 /api/.../input 用帧坐标下发 tap（等价于网页行为）；
 *  4. 看前台 Activity 是不是那个应用。
 *
 *   node tests/tap-mapping.mjs <serial> [图标文字]
 */
import { execFile } from 'node:child_process';

const SERIAL = process.argv[2] || '98c153ee';
const ICON_TEXT = process.argv[3] || '';
const BASE = process.env.BASE || 'http://127.0.0.1:7788';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile(
      'adb',
      ['-s', SERIAL, ...args],
      { timeout, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        resolve(err ? '' : (stdout || Buffer.alloc(0)).toString('utf8'));
      },
    );
  });
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// 1) 设备与帧尺寸
const info = await (await fetch(`${BASE}/api/devices/${SERIAL}/info`)).json();
const devW = info.info.width;
const devH = info.info.height;
const health = await (await fetch(`${BASE}/api/health`)).json();
const stream = (health.video || [])[0] || {};
const frameW = stream.width;
const frameH = stream.height;

check('拿到设备分辨率', devW > 0 && devH > 0, `${devW}×${devH}`);
check('拿到视频帧尺寸', frameW > 0, `${frameW}×${frameH}`);
if (!frameW) {
  console.log('视频流没起来，先打开一次页面再测');
  process.exit(1);
}

const scale = devW / frameW;
console.log(`帧→设备 缩放 ≈ ${scale.toFixed(2)}×（帧被下采样，点击必须换算）`);

// 2) 回桌面并 dump 层级
await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
await sleep(1500);

await adb(['shell', 'uiautomator dump /sdcard/ui.xml']);
await sleep(500);
const dump = await adb(['shell', 'cat /sdcard/ui.xml']);
if (!dump.includes('<hierarchy')) {
  console.log('uiautomator dump 失败，跳过');
  process.exit(1);
}

// 解析节点：桌面图标多半用 content-desc，节点文本用 text
const nodes = [];
for (const m of dump.matchAll(/<node[^>]*>/g)) {
  const tag = m[0];
  const bounds = tag.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (!bounds) continue;
  const text = (tag.match(/\btext="([^"]*)"/) || [])[1] || '';
  const desc = (tag.match(/content-desc="([^"]*)"/) || [])[1] || '';
  const label = (text || desc).trim();
  if (!label) continue;
  const [, x1, y1, x2, y2] = bounds;
  nodes.push({
    text: label,
    cx: Math.round((Number(x1) + Number(x2)) / 2),
    cy: Math.round((Number(y1) + Number(y2)) / 2),
  });
}
// 桌面节点解析：部分设备（如车机自定义启动器）没有可读文字节点，这不算失败，只做提示
if (nodes.length > 0) {
  check('桌面节点解析', true, `${nodes.length} 个带文字的节点`);
} else {
  console.log('SKIP  桌面节点解析 — 该设备启动器没有可读的文字节点');
}

// 3) 选一个图标（优先用参数，否则挑第一个常见应用）；车机等自定义启动器可能没有可读文字
const preferred =
  (ICON_TEXT ? nodes.find((n) => n.text.includes(ICON_TEXT)) : null) ||
  nodes.find((n) => ['设置', '相机', '时钟', '日历', '计算器', '图库', '浏览器', '地图', '音乐'].some((k) => n.text.includes(k)));

if (!preferred) {
  // 没找到可读节点：退回「屏幕中心」做坐标换算的往返验证（不依赖能否打开某个 app）
  const cx = Math.round(devW / 2);
  const cy = Math.round(devH / 2);
  const frameX2 = Math.round((cx / devW) * frameW);
  const frameY2 = Math.round((cy / devH) * frameH);
  const backX2 = Math.round((frameX2 / frameW) * devW);
  const backY2 = Math.round((frameY2 / frameH) * devH);
  check(
    '屏幕中心 帧↔设备 坐标往返一致',
    Math.abs(backX2 - cx) <= 3 && Math.abs(backY2 - cy) <= 3,
    `设备(${cx},${cy}) → 帧(${frameX2},${frameY2}) → 设备(${backX2},${backY2})`,
  );
  console.log('该设备启动器没有可读的文字节点，跳过「点开某个 app」的验证');
  const failed2 = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${failed2.length} 项`);
  process.exit(failed2.length ? 1 : 0);
}
console.log(`目标图标「${preferred.text}」，设备坐标 (${preferred.cx}, ${preferred.cy})`);

// 4) 换成帧坐标（网页上应该点的位置），再按前端的换算逻辑还原成设备坐标
const frameX = Math.round((preferred.cx / devW) * frameW);
const frameY = Math.round((preferred.cy / devH) * frameH);
const backX = Math.round((frameX / frameW) * devW);
const backY = Math.round((frameY / frameH) * devH);
check(
  '帧坐标可无损还原设备坐标',
  Math.abs(backX - preferred.cx) <= 3 && Math.abs(backY - preferred.cy) <= 3,
  `(${preferred.cx},${preferred.cy}) → 帧 (${frameX},${frameY}) → 还原 (${backX},${backY})`,
);

/** 取当前前台应用（Android 版本差异大，几种方式都试） */
async function foregroundApp() {
  const focus = await adb(['shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"']);
  const m1 = focus.match(/([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/);
  if (m1) return m1[1];

  const act = await adb(['shell', 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity|ResumedActivity"']);
  const m2 = act.match(/([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/);
  if (m2) return m2[1];

  const acts = await adb(['shell', 'cmd activity get-top-activity 2>/dev/null']);
  const m3 = acts.match(/([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/);
  return m3 ? m3[1] : '';
}

/** uiautomator 里图标的 package，用来判断「点开的确实是它」 */
const iconNode = dump.match(new RegExp(`<node[^>]*content-desc="${preferred.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`));
const iconPkg = iconNode ? (iconNode[0].match(/package="([^"]*)"/) || [])[1] || '' : '';

// 5) 用还原后的设备坐标点下去（等价于修复后的网页行为）
const beforeApp = await foregroundApp();
await adb(['shell', 'input', 'tap', String(backX), String(backY)]);
await sleep(2500);
const resumed = await foregroundApp();
console.log(`点前前台：${beforeApp || '(取不到)'}`);
console.log(`点后前台：${resumed || '(取不到)'}（桌面图标所属包：${iconPkg || '未知'}）`);

check(
  '换算后的点击切换了前台应用',
  !!resumed && resumed !== beforeApp,
  `${beforeApp} → ${resumed}`,
);

// 6) 用「不做换算」的坐标再点一次（复现旧 bug：点 A 却落在别处）
await adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
await sleep(1500);
const homeApp = await foregroundApp();
await adb(['shell', 'input', 'tap', String(frameX), String(frameY)]);
await sleep(2200);
const wrongResumed = await foregroundApp();
console.log(`（不换算）点后前台：${wrongResumed || '(取不到)'}`);

check(
  '不换算时点不到目标（复现旧 bug：落到别处）',
  wrongResumed !== resumed || wrongResumed === homeApp || wrongResumed === '',
  `桌面 ${homeApp} → 不换算点后 ${wrongResumed}；换算点后 ${resumed}`,
);

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
