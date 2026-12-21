/**
 * H.264 码流工具（浏览器 / Node 通用，零依赖）。
 *
 * 服务端 scrcpy 输出 annexb（00 00 01 / 00 00 00 01 起始码），
 * WebCodecs 的 AVCC 模式则需要 avcC description + 4 字节长度前缀。
 */

/** 扫描 annexb 数据里出现的 NAL 类型集合 */
export function scanNalTypes(u8) {
  const types = new Set();
  for (let i = 0; i + 4 < u8.length; i++) {
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) {
      types.add(u8[i + 3] & 0x1f);
      i += 2;
    } else if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 1) {
      types.add(u8[i + 4] & 0x1f);
      i += 3;
    }
  }
  return types;
}

/** 从 annexb 数据里切出所有 NAL（去掉起始码） */
export function splitAnnexb(u8) {
  const out = [];
  let i = 0;
  let curStart = -1;
  while (i + 3 < u8.length) {
    let scLen = 0;
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) scLen = 3;
    else if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 1) scLen = 4;
    if (scLen) {
      if (curStart >= 0) out.push(u8.subarray(curStart, i));
      curStart = i + scLen;
      i += scLen;
    } else {
      i += 1;
    }
  }
  if (curStart >= 0 && curStart < u8.length) out.push(u8.subarray(curStart));
  return out.filter((n) => n.length > 0);
}

/** 用 SPS/PPS 组 avcC（AVCDecoderConfigurationRecord） */
export function buildAvcC(sps, pps) {
  const parts = [
    new Uint8Array([1, sps[1], sps[2], sps[3], 0xff, 0xe1]),
    new Uint8Array([(sps.length >> 8) & 0xff, sps.length & 0xff]),
    sps,
    new Uint8Array([1]),
    new Uint8Array([(pps.length >> 8) & 0xff, pps.length & 0xff]),
    pps,
  ];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** annexb → AVCC（每个 NAL 前加 4 字节长度）。 */
export function annexbToAvcc(u8) {
  const nals = splitAnnexb(u8);
  let total = 0;
  for (const n of nals) total += 4 + n.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const n of nals) {
    out[off] = (n.length >>> 24) & 0xff;
    out[off + 1] = (n.length >>> 16) & 0xff;
    out[off + 2] = (n.length >>> 8) & 0xff;
    out[off + 3] = n.length & 0xff;
    out.set(n, off + 4);
    off += 4 + n.length;
  }
  return { data: out, count: nals.length };
}
