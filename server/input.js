/**
 * 输入注入：浏览器动作 → adb shell input（走 ADB 协议 exec 服务）。
 * 坐标由前端按「帧尺寸」换算后传入，本层不做 DPI/旋转换算。
 */
import { adbExec, adbText, getShellChannel, hasAdbKeyboard, AdbError } from './adb.js';

export const KEYCODES = {
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  recents: 'KEYCODE_APP_SWITCH',
  menu: 'KEYCODE_MENU',
  power: 'KEYCODE_POWER',
  wake: 'KEYCODE_WAKEUP',
  sleep: 'KEYCODE_SLEEP',
  volumeup: 'KEYCODE_VOLUME_UP',
  volumedown: 'KEYCODE_VOLUME_DOWN',
  mute: 'KEYCODE_VOLUME_MUTE',
  enter: 'KEYCODE_ENTER',
  delete: 'KEYCODE_DEL',
  tab: 'KEYCODE_TAB',
  escape: 'KEYCODE_ESCAPE',
  search: 'KEYCODE_SEARCH',
  screenshot: 'KEYCODE_SYSRQ',
  camera: 'KEYCODE_CAMERA',
  dpadUp: 'KEYCODE_DPAD_UP',
  dpadDown: 'KEYCODE_DPAD_DOWN',
  dpadLeft: 'KEYCODE_DPAD_LEFT',
  dpadRight: 'KEYCODE_DPAD_RIGHT',
  dpadCenter: 'KEYCODE_DPAD_CENTER',
};

const int = (v, name) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) {
    throw new AdbError(`参数 ${name} 必须是数字，收到 ${JSON.stringify(v)}`, { kind: 'bad-request' });
  }
  return n;
};

export async function tap(serial, { x, y }) {
  const X = int(x, 'x');
  const Y = int(y, 'y');
  await adbExec(serial, `input tap ${X} ${Y}`);
  return { action: 'tap', x: X, y: Y };
}

export async function swipe(serial, { x1, y1, x2, y2, duration = 300 }) {
  const a = [int(x1, 'x1'), int(y1, 'y1'), int(x2, 'x2'), int(y2, 'y2')];
  const d = Math.max(50, Math.min(10000, int(duration, 'duration')));
  await adbExec(serial, `input swipe ${a.join(' ')} ${d}`, { timeout: 25000 });
  return { action: 'swipe', points: a, duration: d };
}

export async function longPress(serial, { x, y, duration = 800 }) {
  return swipe(serial, { x1: x, y1: y, x2: x, y2: y, duration });
}

// ---------------------------------------------------------------------------
// 实时触摸流（真正的拖拽）：DOWN → 若干 MOVE → UP
// 走常驻 shell 通道 fire-and-forget，单条设备端耗时约 26ms，25Hz 拖拽跟得上。
// ---------------------------------------------------------------------------
const touching = new Map(); // serial -> {x, y}

export async function touch(serial, { phase, x, y }) {
  const phaseName = String(phase || '').toLowerCase();
  if (!['down', 'move', 'up'].includes(phaseName)) {
    throw new AdbError(`未知触摸阶段 ${JSON.stringify(phase)}`, { kind: 'bad-request' });
  }
  const X = int(x, 'x');
  const Y = int(y, 'y');
  const cmd = `input motionevent ${phaseName.toUpperCase()} ${X} ${Y}`;

  // 优先走常驻通道（快）；通道不可用再退化成独立连接
  let sent = false;
  try {
    const ch = await getShellChannel(serial);
    sent = ch.write(cmd);
  } catch {
    sent = false;
  }
  if (!sent) await adbExec(serial, cmd, { timeout: 10000 });

  if (phaseName === 'up') touching.delete(serial);
  else touching.set(serial, { x: X, y: Y });

  return { action: 'touch', phase: phaseName, x: X, y: Y, channel: sent ? 'shell' : 'exec' };
}

/** 连接断开时兜底：还按着的手指要补一个 UP，否则设备端手势会一直悬着。 */
export async function releaseTouch(serial) {
  const pos = touching.get(serial);
  if (!pos) return null;
  touching.delete(serial);
  try {
    await adbExec(serial, `input motionevent UP ${pos.x} ${pos.y}`, { timeout: 8000 });
  } catch {
    /* ignore */
  }
  return pos;
}

export async function key(serial, { name, keycode }) {
  const code = keycode || KEYCODES[String(name || '').toLowerCase()];
  if (!code) {
    throw new AdbError(`未知按键 ${JSON.stringify(name)}，可用：${Object.keys(KEYCODES).join(', ')}`, {
      kind: 'bad-request',
    });
  }
  await adbExec(serial, `input keyevent ${code}`);
  return { action: 'key', keycode: code };
}

/** 设备 shell 会再解析一次，特殊字符要转义；空格用 %s 表示。 */
function escapeForDeviceShell(input) {
  return input.replace(/ /g, '%s').replace(/([^\w@%+=:,./-])/g, '\\$1');
}

export async function inputText(serial, { text }) {
  const value = String(text ?? '');
  if (!value) return { action: 'text', length: 0, method: 'noop' };

  const ascii = /^[\x20-\x7e\r\n]*$/.test(value);
  if (ascii) {
    const escaped = escapeForDeviceShell(value.replace(/[\r\n]+/g, ' '));
    await adbExec(serial, `input text ${escaped}`, { timeout: 25000 });
    return { action: 'text', length: value.length, method: 'input-text' };
  }

  // 非 ASCII：必须走 ADBKeyboard 的 base64 广播
  let hasIme = false;
  try {
    const out = await adbText(serial, 'pm list packages com.android.adbkeyboard', { timeout: 8000 });
    hasIme = out.includes('com.android.adbkeyboard');
  } catch {
    hasIme = false;
  }

  if (!hasIme) {
    throw new AdbError(
      '设备未安装 ADBKeyboard，无法输入中文/特殊字符。安装 com.android.adbkeyboard（ADBKeyBoard.apk）后重试。',
      { kind: 'no-ime' },
    );
  }

  await adbText(serial, 'ime enable com.android.adbkeyboard/.AdbIME', { timeout: 10000 });
  await adbText(serial, 'ime set com.android.adbkeyboard/.AdbIME', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250));

  const b64 = Buffer.from(value, 'utf8').toString('base64');
  await adbExec(serial, `am broadcast -a ADB_INPUT_B64 --es msg ${b64}`, { timeout: 15000 });
  return { action: 'text', length: value.length, method: 'adbkeyboard' };
}

export async function dispatch(serial, payload) {
  const action = String(payload?.action || '');
  switch (action) {
    case 'tap':
      return tap(serial, payload);
    case 'swipe':
      return swipe(serial, payload);
    case 'longPress':
      return longPress(serial, payload);
    case 'touch':
      return touch(serial, payload);
    case 'key':
      return key(serial, payload);
    case 'text':
      return inputText(serial, payload);
    default:
      throw new AdbError(`不支持的动作 ${JSON.stringify(action)}`, { kind: 'bad-request' });
  }
}
