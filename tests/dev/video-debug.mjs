/** 单独调试 VideoStream：不经过 HTTP/WS 层。 */
import { VideoStream } from '../../server/video.js';

const SERIAL = process.argv[2] || 'R3263H029920';
const s = new VideoStream(SERIAL, { maxSize: 1280, maxFps: 30, bitRate: 4_000_000 });

let binCount = 0;
let binBytes = 0;
const fake = {
  sendJson: (o) => console.log('  [json]', JSON.stringify(o).slice(0, 140)),
  sendBinary: (b) => {
    binCount++;
    binBytes += b.length;
  },
  on: () => {},
};

s.on('error', (e) => console.log('[event error]', e.message));
s.on('header', () => console.log('[event header]', s.width, 'x', s.height, 'codec=', s.codecString, 'device=', s.deviceName));
s.on('streaming', () => console.log('[event streaming]'));
s.on('stopped', (r) => console.log('[event stopped]', r));

console.log('starting…');
s.subscribe(fake);

setTimeout(() => {
  console.log('--- 5s ---');
  console.log('state:', s.state, 'error:', s.error);
  console.log('packets:', s.packets, 'binCount:', binCount, 'binKB:', (binBytes / 1024).toFixed(0));
  console.log('gop:', s.gop.length, 'spsPps:', s.spsPps.map((p) => p.type).join(','));
  console.log('childLog:', (s.childLog || '').slice(-300) || '(empty)');
}, 5000);

setTimeout(() => {
  console.log('--- 10s ---');
  console.log('state:', s.state, 'packets:', s.packets, 'pps:', s.pps.toFixed(1));
  s.stop('debug');
  process.exit(0);
}, 10000);
