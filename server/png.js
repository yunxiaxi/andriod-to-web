/**
 * 纯 Node 的 PNG 编码器 + 缩放。
 *
 * 为什么不用 sharp / jimp：本机没有这些依赖，也不想为一个投屏页面引入原生编译。
 * `adb exec-out screencap`（不带 -p）返回未压缩的 RGBA 原始帧，比设备端 PNG 压缩更快；
 * 缩放 + PNG 编码放在主进程用 zlib 完成，1080p 一帧几十毫秒，够 5~10fps 用。
 */
import zlib from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * RGB24 像素 → PNG。
 * 使用 PNG Sub 滤波器 + zlib level 3：截图类图像体积小、编码快。
 */
export function encodePng(width, height, rgb) {
  const bpp = 3;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 1; // filter: Sub
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? rgb[srcOff + x - bpp] : 0;
      raw[dstOff + 1 + x] = (rgb[srcOff + x] - left) & 0xff;
    }
  }

  const idat = zlib.deflateSync(raw, { level: 3 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * 解码 `adb exec-out screencap` 的原始输出。
 * 头部：width(4, LE) height(4, LE) format(4, LE) [+ colorspace(4)]
 * format: 1=RGBA_8888, 2=RGBX_8888, 5=BGRA_8888
 */
export function decodeRawScreencap(buf) {
  if (!buf || buf.length < 16) throw new Error('screencap 数据过短');
  const width = buf.readUInt32LE(0);
  const height = buf.readUInt32LE(4);
  const format = buf.readUInt32LE(8);

  if (!width || !height || width > 10000 || height > 10000) {
    throw new Error(`screencap 头部异常：${width}x${height}`);
  }

  const pixelBytes = width * height * 4;
  const headerLen = buf.length - pixelBytes;
  if (headerLen !== 12 && headerLen !== 16) {
    throw new Error(`screencap 尺寸不匹配（header=${headerLen}, 期望 12/16）`);
  }

  let order;
  if (format === 1 || format === 2) order = 'rgba';
  else if (format === 5) order = 'bgra';
  else throw new Error(`不支持的 screencap 像素格式 ${format}`);

  return { width, height, format, headerLen, pixels: buf, pixelOffset: headerLen, order };
}

/**
 * RGBA/BGRA 源 → RGB24 输出，box 平均缩放。
 * 缩放系数 >= 1 时退化为直接拷贝（不放大）。
 */
export function resizeToRgb(src, srcW, srcH, dstW, dstH, order = 'rgba', pixelOffset = 0) {
  const out = Buffer.alloc(dstW * dstH * 3);
  const rOff = order === 'bgra' ? 2 : 0;
  const bOff = order === 'bgra' ? 0 : 2;
  const gOff = 1;

  // 预计算每列/每行的源范围，避免重复除法
  const xs = new Int32Array(dstW + 1);
  const ys = new Int32Array(dstH + 1);
  for (let x = 0; x <= dstW; x++) xs[x] = Math.min(srcW - 1, Math.floor((x * srcW) / dstW));
  for (let y = 0; y <= dstH; y++) ys[y] = Math.min(srcH - 1, Math.floor((y * srcH) / dstH));

  let o = 0;
  for (let y = 0; y < dstH; y++) {
    const y0 = ys[y];
    let y1 = ys[y + 1];
    if (y1 <= y0) y1 = y0 + 1;

    for (let x = 0; x < dstW; x++) {
      const x0 = xs[x];
      let x1 = xs[x + 1];
      if (x1 <= x0) x1 = x0 + 1;

      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;

      for (let sy = y0; sy < y1; sy++) {
        let idx = pixelOffset + (sy * srcW + x0) * 4;
        for (let sx = x0; sx < x1; sx++) {
          r += src[idx + rOff];
          g += src[idx + gOff];
          b += src[idx + bOff];
          idx += 4;
          n++;
        }
      }

      out[o++] = (r / n) | 0;
      out[o++] = (g / n) | 0;
      out[o++] = (b / n) | 0;
    }
  }

  return out;
}

/** 一步到位：原始帧 → 目标宽度的 PNG。 */
export function rawFrameToPng(raw, targetWidth) {
  const { width, height, pixels, pixelOffset, order } = raw;
  let dstW = width;
  let dstH = height;
  if (targetWidth && targetWidth < width) {
    dstW = Math.max(64, Math.round(targetWidth));
    dstH = Math.max(36, Math.round((height * dstW) / width));
  }
  const rgb = resizeToRgb(pixels, width, height, dstW, dstH, order, pixelOffset);
  return { png: encodePng(dstW, dstH, rgb), width: dstW, height: dstH };
}
