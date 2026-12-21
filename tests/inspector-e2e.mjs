/**
 * 「点击画面查控件属性」端到端验证：
 *   1) 勾选「点击看属性」后，在画布上点一下 → 出现属性卡；
 *   2) 属性卡里的 class / bounds / 点击点 与接口查询结果一致；
 *   3) 画面上有绿色高亮框；
 *   4) 关闭按钮能收起。
 *
 *   node tests/inspector-e2e.mjs [serial]
 */
import { execFile } from 'node:child_process';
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

  // 先进入系统设置页：桌面/自绘 launcher 可能没有 text 节点，不能据此判功能失败
  await new Promise((resolve) => {
    execFile('adb', ['-s', SERIAL, 'shell', 'am', 'start', '-a', 'android.settings.SETTINGS'], { timeout: 20000 }, () => resolve());
  });
  await sleep(2500);

  // 属性卡只在「控件树」标签下生效（普通操作标签里点击就是纯操作）
  await ws.send('Runtime.evaluate', {
    expression: `[...document.querySelectorAll('.log-tab')].find(b=>b.dataset.log==='tree').click()`,
  });
  for (let i = 0; i < 40; i++) {
    const ready = await ws.send('Runtime.evaluate', {
      expression: `document.getElementById('treeList').children.length>0`,
      returnByValue: true,
    });
    if (ready.result?.value) break;
    await sleep(300);
  }

  const R = (
    await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');const r=c.getBoundingClientRect();return {left:r.left,top:r.top,w:r.width,h:r.height,cw:c.width,ch:c.height};})()`,
      returnByValue: true,
    })
  ).result.value;

  // 选一个有文字的节点作为目标（先抓树）
  // dump 本身约 2 秒，应用启动也有耗时：轮询直到拿到带文字的树，避免偶发空树
  let tree = null;
  for (let i = 0; i < 10; i++) {
    tree = await (await fetch(`${BASE}/api/devices/${SERIAL}/ui-tree`, { signal: AbortSignal.timeout(25000) })).json();
    const treeText = JSON.stringify(tree.tree || []);
    if (/"t":"[^"]+"/.test(treeText) || /"d":"[^"]+"/.test(treeText)) break;
    await sleep(800);
  }
  const flat = (n, o = []) => {
    for (const x of n || []) {
      o.push(x);
      flat(x.ch, o);
    }
    return o;
  };
  const all = flat(tree.tree);
  const target = all.find((n) => (n.t || n.d) && n.b && n.b[2] - n.b[0] > 60);
  if (!target) {
    console.log('SKIP  页面上没有带文字的节点（自绘 UI），不判定为失败');
    process.exit(0);
  }
  const cx = Math.round((target.b[0] + target.b[2]) / 2);
  const cy = Math.round((target.b[1] + target.b[3]) / 2);
  console.log(`目标控件 ${target.c}「${target.t || target.d}」设备坐标 (${cx}, ${cy})`);

  const cssX = R.left + (cx / 2560) * R.w;
  const cssY = R.top + (cy / 1440) * R.h;

  for (const type of ['mousePressed', 'mouseReleased']) {
    await ws.send('Input.dispatchMouseEvent', {
      type,
      x: cssX,
      y: cssY,
      button: 'left',
      clickCount: 1,
      buttons: type === 'mousePressed' ? 1 : 0,
    });
    await sleep(70);
  }

  // 等属性卡出现（服务端要 dump 一次，约 2s）
  let st = null;
  for (let i = 0; i < 40; i++) {
    await sleep(400);
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{
        const p=document.getElementById('inspector');
        const body=document.getElementById('inspectorBody');
        const o=document.getElementById('overlay');
        const ctx=o.getContext('2d');
        const d=ctx.getImageData(0,0,o.width,o.height).data;
        let green=0;
        for(let i=0;i<d.length;i+=16){ if(d[i+1]>150 && d[i+1]>d[i]+40 && d[i+1]>d[i+2]+40) green++; }
        // 按 DOM 结构取键值对（innerText 会被 flex 布局拆行，不可靠）
        const kv={};
        for(const row of body.querySelectorAll('.insp-kv')){
          const k=row.querySelector('.k')?.textContent||'';
          const v=row.querySelector('.v')?.textContent||'';
          if(k) kv[k]=v;
        }
        return JSON.stringify({hidden:p.classList.contains('hidden'), title:document.getElementById('inspectorTitle').textContent, kv, greenPx:green});
      })()`,
      returnByValue: true,
    });
    st = JSON.parse(r.result.value);
    if (!st.hidden && st.kv && st.kv.class) break;
  }

  check('点击后出现属性卡', !!st && !st.hidden, st ? st.title : '');
  check('属性卡含 class 一项', !!st && !!st.kv?.class, `class = ${st?.kv?.class || '(空)'}`);
  // 点击点落在最内层控件里，所以卡片里的 bounds 应当「包含」点击点，而不必等于我挑的那个节点
  const bm = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(st?.kv?.bounds || '');
  check(
    '属性卡的 bounds 包含点击点',
    !!bm && cx >= +bm[1] && cx <= +bm[3] && cy >= +bm[2] && cy <= +bm[4],
    `点击 (${cx},${cy})，卡片 ${bm ? `[${bm[1]},${bm[2]}][${bm[3]},${bm[4]}]` : '无 bounds'}`,
  );
  check('画面上出现绿色高亮框', !!st && st.greenPx > 20, `${st?.greenPx} 个绿色像素`);

  // 关闭
  await ws.send('Runtime.evaluate', { expression: `document.getElementById('inspectorClose').click()` });
  await sleep(300);
  const after = await ws.send('Runtime.evaluate', {
    expression: `document.getElementById('inspector').classList.contains('hidden')`,
    returnByValue: true,
  });
  check('点关闭能收起属性卡', after.result?.value === true);

  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
} finally {
  await page.close();
}
