/**
 * 设备端事件解析器单元测试。
 * 直接喂 getevent -lt 的真实输出行，验证 tap / swipe / longPress 的识别与坐标换算。
 *
 *   node tests/touch-parser.mjs
 */
import { DeviceTouchMonitor } from '../server/device-events.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

/** 构造一个已就绪的 monitor（不真连设备），直接喂行 */
function makeMonitor(maxX = 2559, maxY = 1439, devW = 2560, devH = 1440) {
  const m = new DeviceTouchMonitor('fake', { deviceW: devW, deviceH: devH });
  m.device = { path: '/dev/input/event0', maxX, maxY };
  const events = [];
  m.on('touch', (ev) => events.push(ev));
  return { m, events };
}

const T = (t) => `[${t.toFixed(6).padStart(14)}]`;

function down(x, y, t, tid = '00000000') {
  return [
    `${T(t)} EV_KEY       BTN_TOUCH            DOWN`,
    `${T(t)} EV_ABS       ABS_MT_TRACKING_ID   ${tid}`,
    `${T(t)} EV_ABS       ABS_MT_POSITION_X    ${x.toString(16).padStart(8, '0')}`,
    `${T(t)} EV_ABS       ABS_MT_POSITION_Y    ${y.toString(16).padStart(8, '0')}`,
    `${T(t)} EV_SYN       SYN_REPORT           00000000`,
  ];
}
function move(x, y, t) {
  return [
    `${T(t)} EV_ABS       ABS_MT_POSITION_X    ${x.toString(16).padStart(8, '0')}`,
    `${T(t)} EV_ABS       ABS_MT_POSITION_Y    ${y.toString(16).padStart(8, '0')}`,
    `${T(t)} EV_SYN       SYN_REPORT           00000000`,
  ];
}
function up(t) {
  return [
    `${T(t)} EV_ABS       ABS_MT_TRACKING_ID   ffffffff`,
    `${T(t)} EV_KEY       BTN_TOUCH            UP`,
    `${T(t)} EV_SYN       SYN_REPORT           00000000`,
  ];
}

// ---- 1) 点击 ----
{
  const { m, events } = makeMonitor();
  for (const l of [...down(1200, 700, 1000.0), ...up(1000.12)]) m._testLine(l);
  check('识别点击', events.length === 1 && events[0].action === 'tap', JSON.stringify(events[0]));
  check(
    '点击坐标按设备分辨率换算',
    events[0] && Math.abs(events[0].x - 1200) <= 2 && Math.abs(events[0].y - 700) <= 2,
    `${events[0]?.x},${events[0]?.y}`,
  );
}

// ---- 2) 滑动 ----
{
  const { m, events } = makeMonitor();
  for (const l of [...down(400, 600, 2000.0), ...move(700, 600, 2000.05), ...move(1100, 620, 2000.1), ...up(2000.15)]) {
    m._testLine(l);
  }
  check('识别滑动', events.length === 1 && events[0].action === 'swipe', JSON.stringify(events[0]));
  check(
    '滑动起止坐标正确',
    events[0] && events[0].x === 400 && events[0].x2 >= 1099,
    `${events[0]?.x},${events[0]?.y} → ${events[0]?.x2},${events[0]?.y2}`,
  );
  check('滑动时长与距离', events[0] && events[0].duration >= 100 && events[0].distance > 600, `${events[0]?.duration}ms/${events[0]?.distance}px`);
}

// ---- 3) 长按 ----
{
  const { m, events } = makeMonitor();
  for (const l of [...down(800, 800, 3000.0), ...up(3000.9)]) m._testLine(l);
  check('识别长按', events.length === 1 && events[0].action === 'longPress', JSON.stringify(events[0]));
}

// ---- 4) 坐标换算（触摸范围与设备分辨率不一致时）----
{
  const { m, events } = makeMonitor(1000, 1000, 2000, 2000); // 触摸范围 1000，设备 2000
  for (const l of [...down(500, 250, 4000.0), ...up(4000.1)]) m._testLine(l);
  check(
    '触摸范围与分辨率不同时按比例换算',
    events[0] && events[0].x === 1000 && events[0].y === 500,
    `触摸(500,250)/1000 → 设备(${events[0]?.x},${events[0]?.y})/2000`,
  );
}

// ---- 5) 多点/无坐标的容错 ----
{
  const { m, events } = makeMonitor();
  // 只有 DOWN/UP 没有坐标：不应该抛错，也不应上报半成品
  for (const l of [...down(0, 0, 5000.0).slice(0, 1), ...up(5000.05)]) m._testLine(l);
  check('缺坐标时不误报', events.length === 0, `收到 ${events.length} 条`);
}

// ---- 6) 限流 ----
{
  const { m, events } = makeMonitor();
  let t = 6000;
  for (let i = 0; i < 30; i++) {
    for (const l of [...down(100 + i, 100 + i, t), ...up(t + 0.05)]) m._testLine(l);
    t += 0.05;
  }
  check('高频触摸被限流', events.length <= DeviceTouchMonitor.MAX_PER_SEC + 2, `1 秒内 ${events.length} 条（上限 ${DeviceTouchMonitor.MAX_PER_SEC}）`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
