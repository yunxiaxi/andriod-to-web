/**
 * 极简 WebSocket 服务端（RFC 6455），只实现本项目需要的能力：
 * - 握手（Sec-WebSocket-Accept）
 * - 发送二进制帧（画面）与文本帧（元信息/事件）
 * - 接收带掩码的客户端帧（输入指令）
 *
 * 目标是零依赖，避免为了一个投屏页面去 npm install。
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INCOMING = 4 * 1024 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(payload, opcode) {
  const len = payload.length;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  // 一次分配、一次拷贝：之前先 alloc header 再 Buffer.concat，每帧多一次分配和拷贝
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | opcode; // FIN + opcode
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  payload.copy(out, headerLen);
  return out;
}

export class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#onClose());
    socket.on('error', () => this.#onClose());
    // 帧要立刻出去，不能被 Nagle 攒包
    try {
      socket.setNoDelay(true);
    } catch {
      /* ignore */
    }
  }

  get remoteAddress() {
    return this.req?.socket?.remoteAddress;
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_INCOMING)) {
          this.close(1009, 'frame too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }

      if (len > MAX_INCOMING) {
        this.close(1009, 'frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }

      this.buffer = this.buffer.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close(1000, '');
        return;
      }
      if (opcode === 0x9) {
        this.#sendRaw(encodeFrame(payload, 0xa));
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x0) {
        this.fragments.push(payload);
      } else {
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
      }

      if (!fin) continue;

      const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
      this.fragments = [];
      const op = this.fragmentOpcode;
      this.fragmentOpcode = 0;

      if (op === 0x1) this.emit('message', full.toString('utf8'), false);
      else if (op === 0x2) this.emit('message', full, true);
    }
  }

  #sendRaw(buf) {
    if (this.closed || !this.socket.writable) return false;
    try {
      return this.socket.write(buf);
    } catch {
      this.#onClose();
      return false;
    }
  }

  sendText(text) {
    return this.#sendRaw(encodeFrame(Buffer.from(text, 'utf8'), 0x1));
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    return this.#sendRaw(encodeFrame(buf, 0x2));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.#sendRaw(encodeFrame(payload, 0x8));
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    this.emit('close');
  }
}

/** 在 http server 上挂 WebSocket 升级处理。返回是否已处理。 */
export function handleUpgrade(req, socket, head, onConnection) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return false;
  }

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '',
      '',
    ].join('\r\n'),
  );

  if (head && head.length) socket.unshift(head);
  const conn = new WsConnection(socket, req);
  onConnection(conn, req);
  return true;
}
