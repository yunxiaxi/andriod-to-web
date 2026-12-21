/** web/codec.js 单元测试：annexb/AVCC 转换与 avcC 组装（不需要设备）。 */
import { scanNalTypes, splitAnnexb, buildAvcC, annexbToAvcc } from '../web/codec.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const hex = (u8) => Buffer.from(u8).toString('hex');

const sps = new Uint8Array([0x67, 0x64, 0x00, 0x3c, 0xac, 0xb4]);
const pps = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
const idr = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x21]);
const pframe = new Uint8Array([0x41, 0xe2, 0x18, 0x22]);

check('splitAnnexb 拆出多个 NAL', (() => {
  const data = new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps, 0, 0, 1, ...idr]);
  const nals = splitAnnexb(data);
  return nals.length === 3 && nals[0][0] === 0x67 && nals[1][0] === 0x68 && nals[2][0] === 0x65;
})());

check('scanNalTypes 识别 SPS/PPS/IDR', (() => {
  const data = new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps, 0, 0, 1, ...idr]);
  const types = scanNalTypes(data);
  return types.has(7) && types.has(8) && types.has(5);
})());

check('AVCC：4 字节起始码正确转成长度前缀', (() => {
  const data = new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps]);
  const conv = annexbToAvcc(data);
  if (conv.count !== 2) return false;
  const dv = new DataView(conv.data.buffer);
  return dv.getUint32(0) === sps.length && dv.getUint32(4 + sps.length) === pps.length;
})());

check('AVCC 兼容路径：3 字节起始码正确扩容', (() => {
  const data = new Uint8Array([0, 0, 1, ...idr, 0, 0, 0, 1, ...pframe]);
  const conv = annexbToAvcc(data);
  const expected = 4 + idr.length + 4 + pframe.length;
  const dv = new DataView(conv.data.buffer);
  return conv.count === 2 && conv.data.length === expected && dv.getUint32(0) === idr.length &&
    conv.data[4] === 0x65 && dv.getUint32(4 + idr.length) === pframe.length;
})());

check('AVCC 空数据不抛异常', (() => {
  const conv = annexbToAvcc(new Uint8Array([1, 2, 3]));
  return conv.count === 0 && conv.data.length === 0;
})());

check('buildAvcC 生成合法 avcC', (() => {
  const avcc = buildAvcC(sps, pps);
  // 1 + profile/compat/level(3) + 保留位与 SPS 数(2) + spsLen(2) + sps + ppsCount(1) + ppsLen(2) + pps
  return avcc[0] === 1 && avcc[1] === sps[1] && avcc[4] === 0xff && avcc[5] === 0xe1 &&
    avcc.length === 11 + sps.length + pps.length && hex(avcc).includes('6764003c') && hex(avcc).includes('68ee3c80');
})());

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
