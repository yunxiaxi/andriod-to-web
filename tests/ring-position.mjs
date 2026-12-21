/**
 * 验证「手势圆圈显示位置」与「实际点击位置」一致。
 *
 * 做法：在画布上点一个指定 CSS 位置 →
 *   1) 读操作日志里下发的设备坐标；
 *   2) 从浮层 canvas 里找蓝色像素的质心（圆心）；
 *   3) 把设备坐标换算回「帧坐标 → 显示坐标」，和圆心位置比对。
 *
 *   node tests/ring-position.mjs
 */
import { openPage, sleep } from './lib/cdp.mjs';

const SERIAL = process.argv[2] || 'd87c5cf2';
const BASE = 'http://127.0.0.1:7788';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const page = await openPage(`${BASE}/`);
const ws = page;

try {
  for (let i = 0; i < 90; i++) {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');return c&&c.width>0&&c.classList.contains('visible');})()`,
      returnByValue: true,
    });
    if (r.result?.value) break;
    await sleep(400);
  }
  await sleep(1500);

  const R = (
    await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');const r=c.getBoundingClientRect();return {left:r.left,top:r.top,w:r.width,h:r.height,cw:c.width,ch:c.height};})()`,
      returnByValue: true,
    })
  ).result.value;

  // 在画布上选一个「非中心」的点，避免退化
  const cssX = R.left + R.w * 0.25;
  const cssY = R.top + R.h * 0.4;

  // 先只「按下」，这样浮层上的圆圈还在，可以读它的位置
  await ws.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: cssX,
    y: cssY,
    button: 'left',
    clickCount: 1,
    buttons: 1,
  });
  await sleep(250);

  const ring = (
    await ws.send('Runtime.evaluate', {
      expression: `(()=>{
        const o=document.getElementById('overlay');
        const ctx=o.getContext('2d');
        const d=ctx.getImageData(0,0,o.width,o.height).data;
        let sx=0,sy=0,n=0;
        for(let y=0;y<o.height;y+=2){
          for(let x=0;x<o.width;x+=2){
            const i=(y*o.width+x)*4;
            const r=d[i],g=d[i+1],b=d[i+2],a=d[i+3];
            // 蓝色描边/半透明填充：b 明显大于 r，且有透明度信息
            if(a>10 && b>120 && b>r+40){ sx+=x; sy+=y; n++; }
          }
        }
        return JSON.stringify(n? {cx:sx/n, cy:sy/n, n, size:[o.width,o.height]} : {n:0, size:[o.width,o.height]});
      })()`,
      returnByValue: true,
    })
  ).result.value;
  const ringInfo = JSON.parse(ring);

  await ws.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: cssX,
    y: cssY,
    button: 'left',
    clickCount: 1,
    buttons: 0,
  });
  await sleep(300);

  // 点的瞬间浮层有圈；pointerup 后 160ms 会清掉，所以这里尽快读
  const st = (
    await ws.send('Runtime.evaluate', {
      expression: `(()=>{
        const ops=[...document.getElementById('logOps').children].map(l=>l.innerText.replace(/\\n/g,' '));
        const lastTap=ops.filter(x=>/点击 \\(/.test(x)).pop()||'';
        const m=lastTap.match(/点击 \\((\\d+), (\\d+)\\)/);
        return JSON.stringify({tapDev: m?[+m[1],+m[2]]:null, lastTap});
      })()`,
      returnByValue: true,
    })
  ).result.value;
  const { tapDev, lastTap } = JSON.parse(st);
  console.log('画布', `${R.cw}x${R.ch}`, '显示', `${Math.round(R.w)}x${Math.round(R.h)}`);
  console.log('点击 CSS', Math.round(cssX), Math.round(cssY), '→', lastTap);
  check('拿到下发设备坐标', !!tapDev, JSON.stringify(tapDev));

  // 期望：CSS 位置对应的帧坐标 → 设备坐标
  const expFrameX = ((cssX - R.left) / R.w) * R.cw;
  const expFrameY = ((cssY - R.top) / R.h) * R.ch;
  check(
    '下发的设备坐标与画面位置相符',
    !!tapDev &&
      Math.abs(tapDev[0] - expFrameX * (2560 / R.cw)) <= 6 &&
      Math.abs(tapDev[1] - expFrameY * (1440 / R.ch)) <= 6,
    `期望约 (${Math.round(expFrameX * (2560 / R.cw))}, ${Math.round(expFrameY * (1440 / R.ch))})，实际 ${JSON.stringify(tapDev)}`,
  );

  console.log('圆圈质心（帧坐标）:', ringInfo.n ? `(${Math.round(ringInfo.cx)}, ${Math.round(ringInfo.cy)})` : '未找到');
  check('浮层上画出了手势圆圈', ringInfo.n > 20, `${ringInfo.n} 个蓝色像素，浮层 ${ringInfo.size?.join('x')}`);
  check(
    '圆圈位置 = 鼠标按下位置（帧坐标）',
    ringInfo.n > 20 && Math.abs(ringInfo.cx - expFrameX) <= 12 && Math.abs(ringInfo.cy - expFrameY) <= 12,
    `期望 (${Math.round(expFrameX)}, ${Math.round(expFrameY)})，实际 (${Math.round(ringInfo.cx)}, ${Math.round(ringInfo.cy)})`,
  );

  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
} finally {
  await page.close();
}
