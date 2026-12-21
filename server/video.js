/**
 * 视频通道：用 scrcpy-server 在设备侧硬件编码 H.264，浏览器 WebCodecs 解码。
 *
 * 为什么不用 screencap：设备端单次 screencap 就要 170ms，物理上限约 3fps。
 * scrcpy-server 走 MediaCodec 硬件编码（本机是 OMX.hisi.video.encoder.avc），
 * 1080p@30fps 只有 ~1.8Mbps，浏览器解码零成本。
 *
 * 关键约束（都是实测踩出来的）：
 * 1. scrcpy-server **只服务一个客户端**，客户端断开它自己就退出 →
 *    所以必须由服务端独占持流，再把包扇出给所有浏览器；
 * 2. 华为 ROM 会周期性清空 /data/local/tmp → 每次启动前检查 jar 是否还在，不在就重推；
 * 3. `CLASSPATH=` 前缀必须写成 `export CLASSPATH=...;`，否则 app_process
 *    报 ClassNotFoundException 并 SIGABRT（logcat 里能看到）；
 * 4. 服务端要先 listen，所以用 `tunnel_forward=true` + `adb forward tcp:N localabstract:scrcpy`。
 *
 * 流格式（scrcpy 2.4，实测）：
 *   头部 76 字节 = 设备名(64) + codec 四字符(4，"h264") + 宽(4) + 高(4)
 *   之后每包 = pts(8, 微秒) + size(4) + 一个访问单元（annexb，含 SPS/PPS/IDR）
 */
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

import { adbText, adbExec, adbServiceRequest, adbOpenExec, AdbError } from './adb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JAR_LOCAL = process.env.SCRCPY_JAR || path.resolve(__dirname, '..', '.tools', 'scrcpy-server-v2.4');
const SCRCPY_VERSION = '2.4';
/**
 * 视频头有两种形态（实测 + 对照 scrcpy 2.4 源码）：
 *   A. 12 字节：codec(4) + width(4) + height(4)          ← Streamer.writeVideoHeader
 *   B. 76 字节：deviceName(64) + codec(4) + width(4) + height(4)
 * 不同设备/参数下 server 发的形态不一样，所以两种都要能认。
 */
const VHEADER_CODEC_ONLY = 12;
const VHEADER_WITH_NAME = 76;
const HEADER_SIZE = VHEADER_WITH_NAME; // 兼容旧引用
const FOURCC = new Set(['h264', 'h265', 'av1 ', 'av1\0']);
// 包头的 ptsAndFlags：bit63 = 配置包，bit62 = 关键帧
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const PTS_MASK = (1n << 62n) - 1n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedJar = null;
function localJarMd5() {
  // jar 是构建期固定资源，没必要每次起流都重读并重算 md5
  if (!cachedJar) {
    const buf = fs.readFileSync(JAR_LOCAL);
    cachedJar = { buf, md5: crypto.createHash('md5').update(buf).digest('hex'), size: buf.length };
  }
  return cachedJar;
}

/** 遍历 annexb 缓冲区里的 NAL 单元。 */
export function iterNals(buf) {
  const out = [];
  let i = 0;
  const marks = [];
  while (i + 3 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      marks.push({ start: i, header: i + 3 });
      i += 3;
    } else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      marks.push({ start: i, header: i + 4 });
      i += 4;
    } else {
      i++;
    }
  }
  for (let k = 0; k < marks.length; k++) {
    const m = marks[k];
    if (m.header >= buf.length) continue;
    const end = k + 1 < marks.length ? marks[k + 1].start : buf.length;
    out.push({ start: m.start, end, header: m.header, type: buf[m.header] & 0x1f });
  }
  return out;
}

/** 从 SPS 推出 avc1.PPCCLL，浏览器 configure 需要精确的 profile/level。 */
function codecStringFromSps(spsNal) {
  if (!spsNal || spsNal.length < 4) return 'avc1.42E01E';
  const profile = spsNal[1];
  const compat = spsNal[2];
  const level = spsNal[3];
  const hex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
  return `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
}

/**
 * 统一的二进制帧格式：[pts(8)][flags(1)][sendMs(8)][streamId(4)][payload]
 *  - flags bit0=关键帧 bit1=纯参数集
 *  - sendMs 是服务端发送时刻，浏览器可以据此算出「发出 → 画到屏幕」的真实链路延迟
 *  - streamId 是这条编码流的代号：流重启后旧包可能还在路上，
 *    浏览器靠它把旧流的数据丢掉，避免用新参数解旧帧（表现为花屏）
 */
function framePacket(pts, flags, payload, streamId = 0) {
  const out = Buffer.allocUnsafe(FRAME_HEADER + payload.length);
  out.writeBigUInt64BE(BigInt(pts), 0);
  out.writeUInt8(flags, 8);
  out.writeBigUInt64BE(BigInt(Date.now()), 9);
  out.writeUInt32BE(streamId >>> 0, 17);
  payload.copy(out, FRAME_HEADER);
  return out;
}

const FRAME_HEADER = 21;

const FLAG_KEY = 1;
const FLAG_PARAMS = 2;

/** 每条编码流一个递增值，用于让浏览器区分「旧流残留包」 */
let streamSeq = 0;

export class VideoStream extends EventEmitter {
  constructor(serial, { maxSize = 1280, maxFps = 30, bitRate = 4_000_000, scid = 0 } = {}) {
    super();
    this.serial = serial;
    this.maxSize = maxSize;
    this.maxFps = maxFps;
    this.bitRate = bitRate;
    // scid 决定设备端抽象 socket 名（scrcpy / scrcpy_xxxxxxxx），
    // 用不同 scid 可以在同一台设备上并行起多路编码流（互不抢 socket）。
    // scid 决定设备端抽象 socket 名（scrcpy_xxxxxxxx）。
    // 默认给一个随机值：既能避免和上次残留的 server 抢同一个 socket，
    // 也允许同一台设备并行起多路编码流。
    this.scid = scid ? scid >>> 0 : 0x1000 + Math.floor(Math.random() * 0x8000);
    this.socketName = `scrcpy_${this.scid.toString(16).padStart(8, '0')}`;
    this.subs = new Set();
    this.state = 'idle'; // idle | starting | streaming | error | stopped
    this.error = null;
    this.codec = 'h264';
    this.width = 0;
    this.height = 0;
    this.codecString = 'avc1.42E01E';
    this.deviceName = '';
    this.spsPps = []; // [{type, data}] 参数集，给后加入的浏览器补齐
    this.gop = []; // 从最近一个 IDR 开始的包，用于新订阅者立即出画
    this.packets = 0;
    this.bytes = 0;
    this.pps = 0;
    this.lastPacketAt = 0;
    this.idleTimer = null;
    this.restartCount = 0;
    // EventEmitter 的 'error' 事件没有监听者会直接抛出 → 让整个进程退出。
    // 这里挂一个空监听，真正的错误通过 video-error 消息和 stats 对外暴露。
    this.on('error', () => {});
  }

  get alive() {
    return this.state === 'streaming' || this.state === 'starting';
  }

  /** 最近窗口的平均码率（累计均值会被启动瞬间的突发拉偏）。 */
  #recentKbps() {
    return this.kbpsLast || 0;
  }

  stats() {
    return {
      serial: this.serial,
      state: this.state,
      streamId: this.streamId,
      error: this.error,
      codec: this.codec,
      codecString: this.codecString,
      width: this.width,
      height: this.height,
      maxSize: this.maxSize,
      maxFps: this.maxFps,
      bitRate: this.bitRate,
      subscribers: this.subs.size,
      packets: this.packets,
      pps: Number(this.pps.toFixed(1)),
      kbps: this.#recentKbps(),
      staleSocketDropped: this.staleSocketDropped || 0,
      attachCount: this.attachCount || 0,
      duplicateAttachSkipped: this.duplicateAttachSkipped || 0,
      deviceName: this.deviceName,
    };
  }

  /** 所有订阅者取最大清晰度/帧率；有人要 60 就整体按 60 编码。 */
  #desiredConfig() {
    let width = 0;
    let fps = 0;
    for (const s of this.subs) {
      width = Math.max(width, s.streamWidth || 0);
      fps = Math.max(fps, s.streamFps || 0);
    }
    width = Math.max(480, Math.min(1920, width || 1080));
    fps = Math.max(8, Math.min(120, fps || 30));
    const bitRate = fps <= 30 ? 4_000_000 : fps <= 60 ? 8_000_000 : fps <= 90 ? 12_000_000 : 16_000_000;
    return { width, fps, bitRate };
  }

  /** 由外部（index.js）告知设备真实分辨率，用于随 video-config 下发 */
  setDeviceSize(width, height) {
    if (Number(width) > 0) this.deviceWidth = Number(width);
    if (Number(height) > 0) this.deviceHeight = Number(height);
  }

  subscribe(conn, { width = 1080, fps = 30 } = {}) {
    conn.streamWidth = width;
    conn.streamFps = fps;
    this.subs.add(conn);
    clearTimeout(this.idleTimer);

    conn.on('close', () => {
      this.subs.delete(conn);
      if (this.subs.size === 0) this.#scheduleIdleStop();
    });

    const desired = this.#desiredConfig();
    const configChanged =
      desired.width !== this.maxSize || desired.fps !== this.maxFps || desired.bitRate !== this.bitRate;

    this.maxSize = desired.width;
    this.maxFps = desired.fps;
    this.bitRate = desired.bitRate;

    if (!this.alive) {
      this.start().catch(() => {});
      return;
    }
    if (configChanged) {
      this.restart().catch(() => {});
      return;
    }
    if (this.state === 'streaming') {
      conn.sendJson({
        type: 'video-config',
        streamId: this.streamId,
        codec: this.codecString,
        width: this.width,
        height: this.height,
        deviceName: this.deviceName,
        deviceWidth: this.deviceWidth || 0,
        deviceHeight: this.deviceHeight || 0,
        paramsB64: this.#paramsBase64(),
      });
      this.#sendPrefill(conn);
    }
  }

  #scheduleIdleStop(ms = 30000) {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.subs.size === 0) this.stop('idle');
    }, ms);
    this.idleTimer.unref?.();
  }

  /** 把当前 SPS/PPS 打成 base64，随 video-config 一起下发（annexb 形式，含起始码） */
  #paramsBase64() {
    if (!this.spsPps.length) return '';
    return Buffer.concat(this.spsPps.map((p) => p.data)).toString('base64');
  }

  /** 新订阅者补「参数集 + 最近 GOP」，全部走统一帧格式。 */
  #sendPrefill(conn) {
    // 用文本标记把补发内容圈起来：浏览器在补发阶段不做队列背压，
    // 否则一次性灌 200 多帧会把解码队列顶爆，触发「等关键帧」，
    // 而静止画面下设备根本不再产出关键帧 —— 会永久卡住（真实踩过）。
    conn.sendText(JSON.stringify({ type: 'prefill', active: true, count: this.gop.length }));
    for (const ps of this.spsPps) {
      conn.sendBinary(framePacket(0, FLAG_PARAMS, ps.data, this.streamId));
    }
    // 只补「关键帧 + 其后连续若干帧」：
    //  - 整段 GOP 一次性灌 200 多帧会把浏览器解码队列顶爆，触发重同步；
    //  - 但也不能从中间挑几帧拼接（参考链会断，必花屏）。
    const gop = this.gop;
    let startIdx = 0;
    for (let i = gop.length - 1; i >= 0; i--) {
      if (gop[i].readUInt8(8) & FLAG_KEY) {
        startIdx = i;
        break;
      }
    }
    const prefill = gop.slice(startIdx, startIdx + 16);
    for (const pkt of prefill) {
      conn.sendBinary(pkt);
    }
    conn.sendText(JSON.stringify({ type: 'prefill', active: false }));
  }

  #broadcast(buf) {
    for (const s of this.subs) {
      try {
        s.sendBinary(buf);
      } catch {
        /* 单个连接出错不影响其它 */
      }
    }
  }

  /**
   * 保证设备上有正确的 jar。
   * 用 md5 比对 + base64 分块走 exec 推送，全程不 spawn adb.exe
   * （本机沙箱对 spawn 的放行不稳定，而且华为 ROM 会周期性清空 /data/local/tmp）。
   */
  /**
   * 每次起流前现推一份 jar 到唯一路径。
   *
   * 之前用「缓存一份 + md5 校验」的做法，结果华为和小米都会在几十秒内把
   * /sdcard/Download 和 /data/local/tmp 里的未知文件清掉，导致
   * cp 失败 → CLASSPATH 指空 → app_process 直接 Aborted。
   * 69KB 推一次只要几十毫秒，只在起流/重启时发生，干脆每次现推，换来确定性。
   */
  async #ensureJar() {
    if (!fs.existsSync(JAR_LOCAL)) {
      throw new Error(`本地找不到 scrcpy-server：${JAR_LOCAL}`);
    }
    const { buf, md5 } = localJarMd5();
    const hex = String(this.scid.toString(16)).padStart(8, '0');
    this.jarPath = `/data/local/tmp/scrcpy-${hex}.jar`;

    const b64 = buf.toString('base64');
    const CHUNK = 60000;
    const pieces = [];
    for (let i = 0; i < b64.length; i += CHUNK) pieces.push(b64.slice(i, i + CHUNK));

    const tmpB64 = `/data/local/tmp/scrcpy-${hex}.b64`;
    await adbText(this.serial, `rm -f ${tmpB64}`, { timeout: 10000 });
    for (const piece of pieces) {
      // printf 不解释百分号，base64 字符集对 shell 也安全
      await adbText(this.serial, `printf %s ${piece} >> ${tmpB64}`, { timeout: 25000 });
    }
    const out = await adbText(
      this.serial,
      `base64 -d ${tmpB64} > ${this.jarPath} 2>/dev/null; rm -f ${tmpB64}; chmod 644 ${this.jarPath}; md5sum ${this.jarPath}`,
      { timeout: 30000 },
    );
    this.jarState = 'uploaded';
    if (!out.includes(md5)) {
      throw new Error('scrcpy-server 推送校验失败（设备端 md5 不匹配）');
    }
  }

  async #pickPort() {
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => resolve(port));
      });
      srv.on('error', () => resolve(27183));
    });
  }

  async start() {
    if (this.alive) return;
    this.state = 'starting';
    this.error = null;
    this.startedAt = Date.now();
    this.packets = 0;
    this.bytes = 0;
    this._winBytes = 0;
    this._winAt = 0;
    this.kbpsLast = 0;
    // 必须清掉上一路流的参数集和 GOP：
    // 否则切换清晰度/帧率重启后，新订阅者会拿到「旧 SPS/PPS + 新 IDR」的错配组合，
    // 浏览器解码器直接报 Decoding error 并画出绿屏（真实踩过）。
    this.spsPps = [];
    this.gop = [];
    this.codecString = 'avc1.42E01E';
    this.width = 0;
    this.height = 0;
    // 每次起流都换一个代号：旧流的包一律可以在浏览器侧丢掉
    this.streamId = ++streamSeq;

    try {
      await this.#ensureJar();

      // 建立流：失败（连到脏数据 / server 没起来 / 头不对）就换 scid 重试一次
      let lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await this.#openFlow();
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          this.#teardownFlow();
          if (attempt < 2) {
            this.scid = 0x1000 + Math.floor(Math.random() * 0x8000);
            this.socketName = `scrcpy_${this.scid.toString(16).padStart(8, '0')}`;
            await sleep(900);
          }
        }
      }
      if (lastErr) throw lastErr;

      // 等 SPS/PPS 到手（最多 2 秒）。参数集是解码的前提，
      // 而它有可能在 video-config 之前就到达浏览器，被客户端 configure 时的 reset 清掉。
      // 所以这里等一会儿，把参数集一起塞进 video-config，彻底消除这个竞态。
      for (let i = 0; i < 40 && this.spsPps.length < 2; i++) await sleep(50);

      this.state = 'streaming';
      this.emit('streaming');

      // 通知已订阅者配置 + 补 GOP
      for (const conn of this.subs) {
        conn.sendJson({
          type: 'video-config',
          streamId: this.streamId,
          codec: this.codecString,
          width: this.width,
          height: this.height,
          deviceName: this.deviceName,
          // 设备真实分辨率一起下发：点击坐标换算必须用它，
          // 否则前端还要额外请求 /info，拿不到就会退回帧坐标导致点击偏移
          deviceWidth: this.deviceWidth || 0,
          deviceHeight: this.deviceHeight || 0,
          paramsB64: this.#paramsBase64(),
        });
        this.#sendPrefill(conn);
      }
    } catch (err) {
      this.#fail(err);
      throw err;
    }
  }

  /** 起设备端编码器 + forward + 连流 + 校验头。可被 start() 重试。 */
  async #openFlow() {
    const port = await this.#pickPort();
    this.port = port;

    // 1. 设备侧启动编码器：用长连接 exec 保活（server 生命周期跟着这条连接）
    //    jar 是刚推好的唯一路径，直接用它，不做 cp（cp 会因文件被系统清理而失败）
    const scidArg = ` scid=${String(this.scid.toString(16)).padStart(8, '0')}`;
    // i-frame-interval 调小：关键帧变密（默认可能 10s），
    // 一旦发生丢帧/重同步，最多等 2 秒就能恢复，而不是卡 10 秒。
    const codecOpts = process.env.SCRCPY_CODEC_OPTIONS || 'i-frame-interval=2';
    const cmd =
      `export CLASSPATH=${this.jarPath}; ` +
      `app_process / com.genymobile.scrcpy.Server ${SCRCPY_VERSION} ` +
      `log_level=${process.env.SCRCPY_LOG_LEVEL || 'warn'} max_size=${this.maxSize} max_fps=${this.maxFps} ` +
      `video_bit_rate=${this.bitRate} video_codec_options=${codecOpts} ` +
      `tunnel_forward=true audio=false control=false${scidArg}`;

    this.childLog = '';
    this.shellSocket = await adbOpenExec(this.serial, cmd, { timeout: 15000 });
    this.shellSocket.on('data', (d) => {
      this.childLog = (this.childLog + d.toString()).slice(-2000);
    });
    this.shellSocket.on('close', () => {
      if (this.state === 'streaming' || this.state === 'starting') {
        this.#fail(new Error(`scrcpy-server 退出：${this.childLog.trim().slice(-200) || '无输出'}`));
      }
    });
    this.shellSocket.on('error', () => {});

    // 2. 端口转发：host:port → device localabstract:scrcpy_xxxx
    await adbServiceRequest(
      `host-serial:${this.serial}:forward:tcp:${port};localabstract:${this.socketName}`,
      { timeout: 15000 },
    );

    // 3. 连接并解析
    //    注意：adb forward 会先接受 TCP 连接再去连设备端抽象 socket，
    //    设备端还没 bind 时它能「连上」然后立刻关闭 —— 所以必须等到真有数据才算成功。
    let socket = null;
    for (let i = 0; i < 40 && !socket; i++) {
      socket = await this.#tryConnectWithData(port, 900);
      if (!socket) await sleep(150);
    }
    if (!socket) throw new Error('连接 scrcpy 视频流超时（设备端编码器未就绪）');

    this.socket = socket;
    this.#attachSocket(socket);

    // 等头部解析完成（#attachSocket 里校验失败会走 #fail 并把状态置为 error/stopped）
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (this.width > 0) return;
      if (this.state === 'error' || this.state === 'stopped') {
        throw new Error(this.error || '视频流初始化失败');
      }
      await sleep(80);
    }
    throw new Error('未收到 scrcpy 视频头');
  }

  /** 拆掉当前的 socket / 端口转发 / 设备端进程，便于重试。 */
  #teardownFlow() {
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.socket = null;
    try {
      this.shellSocket?.destroy();
    } catch {
      /* ignore */
    }
    this.shellSocket = null;
    if (this.port) {
      adbServiceRequest(`host-serial:${this.serial}:forward:remove:tcp:${this.port}`, { timeout: 8000 }).catch(
        () => {},
      );
      this.port = null;
    }
    if (this.scid) {
      const hex = String(this.scid.toString(16)).padStart(8, '0');
      adbExec(this.serial, `pkill -f "scid=${hex}"`, { timeout: 8000 }).catch(() => {});
    }
    this.width = 0;
    this.height = 0;
  }

  /** 连上并等到第一块数据；只连上但立刻被关（设备端还没 listen）算失败。 */
  #tryConnectWithData(port, timeout = 900) {
    return new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      let settled = false;
      const finish = (ok, firstChunk) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        if (!ok) {
          socket.destroy();
          return resolve(null);
        }
        if (firstChunk && firstChunk.length) socket.unshift(firstChunk);
        resolve(socket);
      };
      const timer = setTimeout(() => finish(false), timeout);
      socket.once('data', (chunk) => finish(true, chunk));
      socket.once('error', () => finish(false));
      socket.once('close', () => finish(false));
    });
  }

  #fail(err) {
    this.state = 'error';
    this.error = err?.message || String(err);
    this.emit('error', err);
    this.#broadcastJson({ type: 'video-error', message: this.error });
    this.stop('failed');
  }

  #broadcastJson(obj) {
    const t = JSON.stringify(obj);
    for (const s of this.subs) {
      try {
        s.sendText(t);
      } catch {
        /* ignore */
      }
    }
  }

  #waitHeader(timeout) {
    if (this.width) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeout);
      const onHeader = () => {
        clearTimeout(t);
        this.off('header', onHeader);
        resolve(true);
      };
      this.on('header', onHeader);
    });
  }

  #attachSocket(socket) {
    // 同一 socket 只允许挂一次：重复 attach 会让每个包被处理两遍
    // （现象是浏览器收到的 payload 里 NAL 成对重复，解码器直接拒绝）
    if (socket._attached) {
      this.duplicateAttachSkipped = (this.duplicateAttachSkipped || 0) + 1;
      return;
    }
    socket._attached = true;
    this.attachCount = (this.attachCount || 0) + 1;

    let buf = Buffer.alloc(0);
    let headerDone = false;

    socket.on('data', (chunk) => {
      // 代际守卫：流重启后，旧 socket 可能还会吐残留数据。
      // 如果不拦住，这些包会被打上新 streamId 发给浏览器，
      // 客户端就会拿旧流的帧去喂新解码器 —— 表现就是切换画面后花屏。
      if (this.socket !== socket) {
        this.staleSocketDropped = (this.staleSocketDropped || 0) + 1;
        return;
      }
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      if (!headerDone) {
        if (buf.length < 12) return;
        const head4 = buf.subarray(0, 4).toString('latin1');
        if (process.env.SCRCPY_DUMP_HEADER) {
          console.log('[video] 原始前 96 字节:', buf.subarray(0, Math.min(96, buf.length)).toString('hex'));
          console.log('[video] 前 4 字节 ASCII:', JSON.stringify(head4));
        }

        if (FOURCC.has(head4)) {
          // A 形态：codec + width + height（scrcpy 2.4 的标准视频头）
          this.codec = head4.trim() || 'h264';
          this.width = buf.readUInt32BE(4);
          this.height = buf.readUInt32BE(8);
          buf = buf.subarray(VHEADER_CODEC_ONLY);
        } else if (buf.length >= VHEADER_WITH_NAME) {
          // B 形态：deviceName(64) + codec + width + height
          const head64 = buf.subarray(64, 68).toString('latin1');
          if (!FOURCC.has(head64)) {
            this.headDump = buf.subarray(0, 96).toString('hex');
            this.#fail(
              new Error(
                `scrcpy 视频头无法识别（两种格式都不匹配）；前 96 字节=${this.headDump}` +
                  (this.childLog ? `；server 日志=${this.childLog.trim().slice(-160)}` : ''),
              ),
            );
            return;
          }
          this.deviceName = buf.subarray(0, 64).toString('latin1').replace(/\0.*$/, '');
          this.codec = head64.trim() || 'h264';
          this.width = buf.readUInt32BE(68);
          this.height = buf.readUInt32BE(72);
          buf = buf.subarray(VHEADER_WITH_NAME);
        } else {
          return; // 数据还不够判断
        }

        if (this.width < 64 || this.width > 4096 || this.height < 64 || this.height > 4096) {
          this.headDump = buf.subarray(0, 96).toString('hex');
          this.#fail(new Error(`scrcpy 视频头尺寸异常：${this.width}x${this.height}`));
          return;
        }

        this.headMode = this.deviceName ? 'name+meta' : 'meta-only';
        headerDone = true;
        this.emit('header');
      }

      while (buf.length >= 12) {
        const ptsAndFlags = buf.readBigUInt64BE(0);
        const size = buf.readUInt32BE(8);
        if (process.env.SCRCPY_DUMP_HEADER && (this._dbgPkts || 0) < 10) {
          this._dbgPkts = (this._dbgPkts || 0) + 1;
          const head = buf.subarray(12, 12 + Math.min(10, size)).toString('hex');
          const flagsDbg = (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n ? 'KEY' : (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n ? 'CFG' : '---';
          console.log(`[video] 包#${this._dbgPkts} size=${size} flags=${flagsDbg} head=${head}`);
        }
        if (size === 0 || size > 8 * 1024 * 1024) {
          this.#fail(new Error(`视频包长度异常：${size}`));
          return;
        }
        if (buf.length < 12 + size) break;
        const payload = buf.subarray(12, 12 + size);
        buf = buf.subarray(12 + size);

        const isConfig = (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n;
        const isKey = (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n;
        const pts = Number(ptsAndFlags & PTS_MASK);
        this.#onPacket(pts, payload, { isConfig, isKey });
      }
    });

    socket.on('error', (err) => {
      if (this.state === 'streaming' || this.state === 'starting') {
        this.#fail(new Error(`视频流连接错误：${err.message}`));
      }
    });
    socket.on('close', () => {
      if (this.state === 'streaming' || this.state === 'starting') {
        this.#fail(new Error('视频流连接被关闭'));
      }
    });
  }

  #onPacket(pts, payload, meta = {}) {
    this.packets += 1;
    this.bytes += payload.length;
    const now = Date.now();
    this.lastPacketAt = now;

    // 每秒滚动统计一次码率
    this._winBytes = (this._winBytes || 0) + payload.length;
    if (!this._winAt) this._winAt = now;
    if (now - this._winAt >= 1000) {
      this.kbpsLast = Math.round((this._winBytes * 8) / 1000 / ((now - this._winAt) / 1000));
      this._winBytes = 0;
      this._winAt = now;
    }

    const firstType = payload.length > 4 && payload[0] === 0 && payload[1] === 0
      ? payload[2] === 1
        ? payload[3] & 0x1f
        : payload[2] === 0 && payload[3] === 1
          ? payload[4] & 0x1f
          : -1
      : -1;
    // 普通 P 帧不必再整包扫描：scrcpy 的包头已带 key/config 标志，
    // 首个 NAL 也足够识别参数集。只有关键帧/配置包/参数集未齐时才全量扫描。
    const needNalScan = meta.isKey || meta.isConfig || this.spsPps.length < 2 || firstType === 7 || firstType === 8;
    const nals = needNalScan ? iterNals(payload) : [];
    let hasIdr = !!meta.isKey || firstType === 5;
    let hasConfig = !!meta.isConfig || firstType === 7 || firstType === 8;

    for (const n of nals) {
      if (n.type === 7) {
        hasConfig = true;
        const data = payload.subarray(n.start, n.end);
        this.spsPps = this.spsPps.filter((p) => p.type !== 7);
        this.spsPps.push({ type: 7, data: Buffer.from(data) });
        this.codecString = codecStringFromSps(payload.subarray(n.header));
      } else if (n.type === 8) {
        hasConfig = true;
        const data = payload.subarray(n.start, n.end);
        this.spsPps = this.spsPps.filter((p) => p.type !== 8);
        this.spsPps.push({ type: 8, data: Buffer.from(data) });
      } else if (n.type === 5) {
        hasIdr = true;
      }
    }
    if (hasConfig) this.spsPps.sort((a, b) => a.type - b.type);

    let flags = 0;
    if (hasIdr) flags |= FLAG_KEY;
    if (hasConfig && !hasIdr) flags |= FLAG_PARAMS;

    // 浏览器侧帧格式：[pts(8)][flags(1)][sendMs(8)][streamId(4)][annexb payload]
    const out = framePacket(pts, flags, payload, this.streamId);

    if (hasIdr) {
      this.gop = [];
      this.gopBytes = 0;
    }
    this.gop.push(out);
    this.gopBytes = (this.gopBytes || 0) + out.length;
    if (this.gop.length > 240 || this.gopBytes > 12 * 1024 * 1024) {
      // 不能把「IDR + 最近 200 帧」拼起来：中间被挖掉的那些帧是后面帧的参考，
      // 拼出来的 GOP 参考链是断的，新订阅者一进来就花屏（真实踩过）。
      // 要么整段留着，要么清空等下一个 IDR。除了帧数再限制字节数，避免大码率下缓存膨胀。
      this.gop = [];
      this.gopBytes = 0;
      this.gopDroppedForContinuity = (this.gopDroppedForContinuity || 0) + 1;
    }

    this.pps = this.pps * 0.9 + 1 * 0.1;
    this.#broadcast(out);
  }

  /** 参数变了就重启编码流（scrcpy 的 max_fps/size/bitrate 只在启动时生效）。 */
  async restart() {
    const wasAlive = this.alive;
    this.stop('config-change');
    if (!wasAlive && this.subs.size === 0) return;
    await sleep(1000); // 等设备端 encoder 释放
    // 换一个抽象 socket 名，避免和还在退场的旧 server 抢 bind
    this.scid = 0x1000 + Math.floor(Math.random() * 0x8000);
    this.socketName = `scrcpy_${this.scid.toString(16).padStart(8, '0')}`;
    try {
      this.state = 'idle';
      this.restartCount += 1;
      await this.start();
    } catch (err) {
      this.#fail(err);
    }
  }

  stop(reason = 'stopped') {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.stopReason = reason;
    clearTimeout(this.idleTimer);
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.socket = null;
    try {
      this.shellSocket?.destroy();
    } catch {
      /* ignore */
    }
    this.shellSocket = null;
    if (this.port) {
      adbServiceRequest(`host-serial:${this.serial}:forward:remove:tcp:${this.port}`, { timeout: 8000 }).catch(
        () => {},
      );
    }
    // 按 scid 精确杀掉设备端这一路 server，避免残留进程占着编码器和抽象 socket
    if (this.scid) {
      const hex = String(this.scid.toString(16)).padStart(8, '0');
      adbExec(this.serial, `pkill -f "scid=${hex}"`, { timeout: 8000 }).catch(() => {});
    }
    this.gop = [];
    this.spsPps = [];
    this.emit('stopped', reason);
  }
}

const streams = new Map();

export function getVideoStream(serial) {
  let s = streams.get(serial);
  if (!s) {
    s = new VideoStream(serial);
    streams.set(serial, s);
  }
  return s;
}

export function stopAllVideoStreams() {
  for (const s of streams.values()) s.stop('shutdown');
  streams.clear();
}

export function videoSnapshot() {
  return [...streams.values()].map((s) => s.stats());
}
