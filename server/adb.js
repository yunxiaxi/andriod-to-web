/**
 * ADB 执行层 —— 直接说 ADB 协议，不 spawn 子进程。
 *
 * 为什么不 execFile('adb')：
 * 1. 当前环境（Windows + Node 26 + 沙箱）里 Node 的所有 spawn 都被拒绝（EPERM），
 *    连 cmd.exe 都起不来，所以「Node 调 adb.exe」这条路走不通；
 * 2. 直连 adb server 的 5037 端口反而更快（省掉每次进程启动 100~200ms），
 *    也没有 Windows 下 shell 吞引号、CRLF 破坏二进制的老问题；
 * 3. 二进制帧直接走 socket，天然零拷贝语义。
 *
 * 协议：连接 5037 → 发「4 位十六进制长度 + 请求串」→ 读 "OKAY"/"FAIL"。
 *   - host:version / host:devices-l  （全局服务）
 *   - host:transport:<serial>        （切到指定设备）
 *   - exec:<shell 命令>              （在该设备执行，返回原始字节流）
 */
import net from 'node:net';
import { execFile } from 'node:child_process';

const HOST = process.env.ADB_HOST || '127.0.0.1';
const PORT = Number(process.env.ADB_PORT || 5037);

export class AdbError extends Error {
  constructor(message, { code = null, stderr = '', kind = 'adb-error' } = {}) {
    super(message);
    this.name = 'AdbError';
    this.code = code;
    this.stderr = stderr;
    this.kind = kind;
  }
}

function classify(text) {
  const s = (text || '').toLowerCase();
  if (s.includes('device offline')) return 'offline';
  if (s.includes('unauthorized')) return 'unauthorized';
  if (s.includes('no devices') || s.includes('device not found') || s.includes('not found')) return 'no-device';
  if (s.includes('closed') || s.includes('connection reset') || s.includes('broken pipe')) return 'disconnected';
  if (s.includes('more than one device')) return 'multiple-devices';
  return 'adb-error';
}

function encodeRequest(text) {
  const body = Buffer.from(text, 'utf8');
  const len = Buffer.from(body.length.toString(16).padStart(4, '0'), 'ascii');
  return Buffer.concat([len, body]);
}

/** 带缓冲的 socket 读取器：ADB 协议是「定长状态 + 长度前缀 + 流」三明治。 */
class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.endError = null;
    this.waiters = [];

    socket.on('data', (chunk) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.#pump();
    });
    socket.on('end', () => {
      this.ended = true;
      this.#pump();
    });
    socket.on('close', () => {
      this.ended = true;
      this.#pump();
    });
    socket.on('error', (err) => {
      this.ended = true;
      this.endError = err;
      this.#pump();
    });
  }

  #pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (w.n !== Infinity && this.buf.length >= w.n) {
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(Buffer.from(out));
        continue;
      }
      if (this.ended && (w.n === Infinity ? this.buf.length : this.buf.length >= w.n)) {
        const out = this.buf;
        this.buf = Buffer.alloc(0);
        this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(out);
        continue;
      }
      if (this.ended) {
        this.waiters.shift();
        clearTimeout(w.timer);
        if (this.endError) w.reject(this.endError);
        else w.resolve(this.buf.subarray(0, this.buf.length));
        continue;
      }
      break;
    }
  }

  read(n, timeout = 15000) {
    if (!this.ended && this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(Buffer.from(out));
    }
    return new Promise((resolve, reject) => {
      const waiter = { n, resolve, reject, timer: null };
      if (timeout > 0 && timeout !== Infinity) {
        waiter.timer = setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new AdbError(`读取 adb 响应超时（${timeout}ms）`, { kind: 'timeout' }));
        }, timeout);
      }
      this.waiters.push(waiter);
      this.#pump();
    });
  }

  readAll(timeout = 30000) {
    return this.read(Infinity, timeout);
  }
}

function connectSocket(timeout = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PORT, HOST);
    let settled = false;
    const fail = (msg, kind = 'adb-server-down') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new AdbError(msg, { kind }));
    };
    socket.setNoDelay(true);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', (err) => fail(`无法连接 adb server（${HOST}:${PORT}）：${err.message}`));
    setTimeout(() => fail(`连接 adb server 超时（${HOST}:${PORT}）`, 'adb-server-down'), timeout);
  });
}

/** 用 adb.exe 拉起 server；只在 TCP 连不上时调用。 */
let startPromise = null;
function startAdbServerCli(timeout = 8000) {
  if (startPromise) return startPromise;
  startPromise = new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      startPromise = null;
      resolve(ok);
    };
    try {
      const child = execFile(
        process.env.ADB_PATH || 'adb',
        ['start-server'],
        { windowsHide: true, timeout },
        (err) => finish(!err),
      );
      child.on?.('error', () => finish(false));
    } catch {
      finish(false);
    }
    setTimeout(() => finish(false), timeout + 500);
  });
  return startPromise;
}

/** 连不上就尝试拉起 adb server 再重试一次（adb server 可能被外部杀掉）。 */
async function connectWithRecovery(timeout = 5000, retried = false) {
  try {
    return await connectSocket(timeout);
  } catch (err) {
    if (!retried) {
      const started = await startAdbServerCli();
      if (started) return connectWithRecovery(timeout, true);
    }
    throw err;
  }
}

async function readStatus(reader) {
  const status = (await reader.read(4, 10000)).toString('ascii');
  if (status === 'OKAY') return 'OKAY';
  if (status === 'FAIL') {
    const lenBuf = await reader.read(4, 10000);
    const n = parseInt(lenBuf.toString('ascii'), 16);
    const msg = n > 0 ? (await reader.read(n, 10000)).toString('utf8') : 'adb 返回 FAIL';
    throw new AdbError(msg, { kind: classify(msg) });
  }
  throw new AdbError(`adb 协议异常：收到 ${JSON.stringify(status)}`, { kind: 'protocol' });
}

/** 直接请求 adb server 的全局服务（host:*) 。 */
export async function adbHost(service, timeout = 10000) {
  const socket = await connectWithRecovery();
  const reader = new Reader(socket);
  try {
    socket.write(encodeRequest(service));
    await readStatus(reader);
    const lenBuf = await reader.read(4, timeout);
    const n = parseInt(lenBuf.toString('ascii'), 16);
    const body = n > 0 ? await reader.read(n, timeout) : Buffer.alloc(0);
    return body;
  } finally {
    socket.destroy();
  }
}

/** 在指定设备上执行 shell 命令，返回原始字节流。 */
export async function adbExec(serial, command, { timeout = 20000, binary = true } = {}) {
  const socket = await connectWithRecovery();
  const reader = new Reader(socket);
  try {
    socket.write(encodeRequest(`host:transport:${serial}`));
    await readStatus(reader);
    socket.write(encodeRequest(`exec:${command}`));
    await readStatus(reader);
    const out = await reader.readAll(timeout);
    return binary ? out : out.toString('utf8');
  } finally {
    socket.destroy();
  }
}

/** 执行并返回文本；顺带把设备端常见错误行识别成异常。 */
export async function adbText(serial, command, opts = {}) {
  const out = await adbExec(serial, command, opts);
  const text = out.toString('utf8');
  if (/^(?:error|exception|permission denied)/im.test(text.trim()) && text.length < 2000) {
    const firstLine = text.trim().split('\n')[0];
    throw new AdbError(`设备执行失败：${firstLine}`, { kind: 'device-command-failed' });
  }
  return text;
}

/**
 * 只读 OKAY 状态的请求（如 host:forward / host:killforward），
 * 这类服务成功时没有长度前缀的响应体。
 */
export async function adbServiceRequest(service, { timeout = 10000 } = {}) {
  const socket = await connectWithRecovery();
  const reader = new Reader(socket);
  try {
    socket.write(encodeRequest(service));
    await readStatus(reader);
    return { ok: true };
  } finally {
    socket.destroy();
  }
}

/**
 * 打开一个长期存活的 exec 通道并返回 socket（调用方负责消费数据与关闭）。
 * 用来跑 scrcpy-server 这类必须常驻的设备端进程 —— 不依赖本机 spawn adb.exe。
 */
export async function adbOpenExec(serial, command, { timeout = 10000 } = {}) {
  const socket = await connectWithRecovery();
  let buf = Buffer.alloc(0);
  let phase = 0;

  const readStatus = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.removeAllListeners('data');
        reject(new AdbError(`adb 响应超时（${timeout}ms）`, { kind: 'timeout' }));
      }, timeout);

      const feed = () => {
        if (phase < 2) {
          // 阶段 0/1：读状态码
          if (buf.length < 4) return false;
          const status = buf.subarray(0, 4).toString('ascii');
          if (status === 'OKAY') {
            buf = buf.subarray(4);
            return 'okay';
          }
          if (status === 'FAIL') {
            if (buf.length < 8) return false;
            const n = parseInt(buf.subarray(4, 8).toString('ascii'), 16);
            if (buf.length < 8 + n) return false;
            const msg = buf.subarray(8, 8 + n).toString('utf8');
            clearTimeout(timer);
            socket.removeAllListeners('data');
            reject(new AdbError(msg, { kind: classify(msg) }));
            return 'failed';
          }
          clearTimeout(timer);
          socket.removeAllListeners('data');
          reject(new AdbError(`adb 协议异常：${JSON.stringify(status)}`, { kind: 'protocol' }));
          return 'failed';
        }
        return false;
      };

      const onData = (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        const r = feed();
        if (r === 'okay') {
          clearTimeout(timer);
          socket.off('data', onData);
          resolve(true);
        }
      };

      socket.on('data', onData);
      socket.once('error', (err) => {
        clearTimeout(timer);
        socket.off('data', onData);
        reject(err);
      });
    });

  // 1) transport
  socket.write(encodeRequest(`host:transport:${serial}`));
  await readStatus();
  // 2) exec
  socket.write(encodeRequest(`exec:${command}`));
  await readStatus();

  // 把首包里多读到的内容还给调用方
  if (buf.length) socket.unshift(buf);
  return socket;
}

/**
 * 确认 adb server 在跑。
 * 端口连不上时尝试用 adb.exe 启动（自救）；某些沙箱里 spawn 会被拒绝，此时给出明确提示。
 */
export async function ensureAdbServer() {
  try {
    await adbHost('host:version', 4000);
    return { ok: true, started: false };
  } catch {
    /* 继续尝试启动 */
  }

  const started = await startAdbServerCli();

  try {
    await adbHost('host:version', 4000);
    return { ok: true, started };
  } catch (err) {
    return {
      ok: false,
      started: false,
      message: `adb server 未运行且无法自动启动（${err.message}）。请先在终端执行 adb start-server，或直接双击 start.cmd 启动本项目。`,
    };
  }
}

export async function adbVersion() {
  const body = await adbHost('host:version', 6000);
  const hex = body.toString('ascii').trim();
  const n = parseInt(hex, 16);
  // adb server 用 4 位十六进制报版本号：0x0028 → 40 → 1.0.40
  return Number.isFinite(n) ? `1.0.${n}` : hex;
}

const DEVICE_STATE_HINT = {
  device: '就绪',
  offline: '设备离线',
  unauthorized: '未授权，请在手机上确认 USB 调试',
  recovery: 'recovery 模式',
  sideload: 'sideload 模式',
  bootloader: 'bootloader 模式',
  'no-permissions': '无权限',
};

export function stateHint(state) {
  return DEVICE_STATE_HINT[state] || state;
}

/** 解析 host:devices-l。 */
export async function listDevices() {
  const body = await adbHost('host:devices-l', 8000);
  const text = body.toString('utf8');
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state] = parts;
    const meta = {};
    for (const p of parts.slice(2)) {
      const i = p.indexOf(':');
      if (i > 0) meta[p.slice(0, i)] = p.slice(i + 1);
    }
    devices.push({
      serial,
      state,
      stateHint: stateHint(state),
      online: state === 'device',
      model: (meta.model || '').replace(/_/g, ' '),
      product: meta.product || '',
      device: meta.device || '',
      transportId: meta.transport_id || '',
    });
  }
  return devices;
}

function firstMatch(text, re) {
  const m = text.match(re);
  return m ? m[1] : '';
}

/** 设备基础信息（分辨率优先 Override size）。 */
export async function deviceInfo(serial) {
  const [sizeOut, densityOut, model, release, sdk, abi] = await Promise.all([
    adbText(serial, 'wm size', { timeout: 10000 }).catch(() => ''),
    adbText(serial, 'wm density', { timeout: 10000 }).catch(() => ''),
    adbText(serial, 'getprop ro.product.model', { timeout: 8000 }).catch(() => ''),
    adbText(serial, 'getprop ro.build.version.release', { timeout: 8000 }).catch(() => ''),
    adbText(serial, 'getprop ro.build.version.sdk', { timeout: 8000 }).catch(() => ''),
    adbText(serial, 'getprop ro.product.cpu.abi', { timeout: 8000 }).catch(() => ''),
  ]);

  const overrideSize = firstMatch(sizeOut, /Override size:\s*(\d+x\d+)/i);
  const physicalSize = firstMatch(sizeOut, /Physical size:\s*(\d+x\d+)/i);
  const effective = overrideSize || physicalSize;
  const [w, h] = effective ? effective.split('x').map(Number) : [0, 0];

  return {
    serial,
    model: model.trim() || '未知机型',
    android: release.trim() || '',
    sdk: sdk.trim() || '',
    abi: abi.trim() || '',
    physicalSize,
    overrideSize,
    width: w,
    height: h,
    density: Number(firstMatch(densityOut, /(\d+)/)) || 0,
  };
}

/** 是否安装了 ADBKeyboard（中文输入用）。 */
export async function hasAdbKeyboard(serial) {
  try {
    const out = await adbText(serial, 'pm list packages com.android.adbkeyboard', { timeout: 8000 });
    return out.includes('com.android.adbkeyboard');
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 常驻 shell 通道：拖拽时要按 ~25Hz 连续下发 input motionevent，
// 每条都新建 TCP+transport+exec 的话握手 10~20ms 且会把设备端进程打满。
// 这里一次开好，之后只写不读（fire-and-forget），单条设备端处理约 26ms。
// ---------------------------------------------------------------------------
const shellChannels = new Map();

export class ShellChannel {
  constructor(serial) {
    this.serial = serial;
    this.socket = null;
    this.ready = false;
    this.buffer = '';
    this.connecting = null;
    this.lastError = null;
  }

  async connect() {
    if (this.ready) return true;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const socket = await connectWithRecovery();
      this.socket = socket;
      socket.on('data', (d) => {
        // 只留最近一点输出，防止缓冲无限增长（我们基本不读内容）
        this.buffer = (this.buffer + d.toString('utf8')).slice(-2048);
      });
      socket.on('close', () => {
        this.ready = false;
        this.socket = null;
        shellChannels.delete(this.serial);
      });
      socket.on('error', (err) => {
        this.lastError = err.message;
      });

      socket.write(encodeRequest(`host:transport:${this.serial}`));
      await this.#waitStatus(socket);
      socket.write(encodeRequest('shell:'));
      await this.#waitStatus(socket);

      this.ready = true;
      return true;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  #waitStatus(socket) {
    return new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => {
        socket.removeListener('data', onData);
        reject(new AdbError('打开 shell 通道超时', { kind: 'timeout' }));
      }, 8000);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.length < 4) return;
        const status = buf.subarray(0, 4).toString('ascii');
        clearTimeout(timer);
        socket.removeListener('data', onData);
        if (status === 'OKAY') resolve();
        else reject(new AdbError(`打开 shell 通道失败：${status}`, { kind: 'protocol' }));
      };
      socket.on('data', onData);
    });
  }

  /** 只写不读。返回 false 表示通道不可用（调用方自行兜底）。 */
  write(line) {
    if (!this.ready || !this.socket?.writable) return false;
    try {
      this.socket.write(line.endsWith('\n') ? line : line + '\n');
      return true;
    } catch {
      return false;
    }
  }

  close() {
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.ready = false;
    shellChannels.delete(this.serial);
  }
}

export async function getShellChannel(serial) {
  let ch = shellChannels.get(serial);
  if (!ch) {
    ch = new ShellChannel(serial);
    shellChannels.set(serial, ch);
  }
  await ch.connect();
  return ch;
}

export function closeShellChannel(serial) {
  shellChannels.get(serial)?.close();
}
