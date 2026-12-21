/**
 * 浏览模式（控件树标签）验证：
 *   1) 在控件树标签下点击画面 → 只选中控件，**不向设备下发任何输入**；
 *   2) 选中后：侧栏出现属性详情、画面上有绿色高亮、树里对应行被选中；
 *   3)「显示边框」能叠加所有控件边框；
 *   4) 切回操作日志标签后，点击恢复为真实点击（会下发 tap）。
 *
 *   node tests/browse-mode-e2e.mjs [serial]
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
  await sleep(1200);

  // 切到控件树标签（浏览模式）
  await ws.send('Runtime.evaluate', {
    expression: `[...document.querySelectorAll('.log-tab')].find(b=>b.dataset.log==='tree').click()`,
  });
  // 等树到达
  for (let i = 0; i < 40; i++) {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(document.getElementById('treeList').children.length>0)`,
      returnByValue: true,
    });
    if (r.result?.value) break;
    await sleep(400);
  }
  await sleep(800);

  const R = (
    await ws.send('Runtime.evaluate', {
      expression: `(()=>{const c=document.getElementById('screen');const r=c.getBoundingClientRect();return {left:r.left,top:r.top,w:r.width,h:r.height,cw:c.width,ch:c.height};})()`,
      returnByValue: true,
    })
  ).result.value;

  const clickAt = async (devX, devY) => {
    const cssX = R.left + (devX / 2560) * R.w;
    const cssY = R.top + (devY / 1440) * R.h;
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
  };

  const readState = async () => {
    const r = await ws.send('Runtime.evaluate', {
      expression: `(()=>{
        const ops=[...document.getElementById('logOps').children].map(l=>l.innerText.replace(/\\n/g,' '));
        const detail=document.getElementById('treeDetail');
        const card=document.getElementById('inspector');
        const toggle=document.getElementById('inspectToggle');
        const o=document.getElementById('overlay');
        const ctx=o.getContext('2d');
        const d=ctx.getImageData(0,0,o.width,o.height).data;
        let green=0, blue=0;
        for(let i=0;i<d.length;i+=16){
          if(d[i+3]>5){ if(d[i+1]>d[i]+30&&d[i+1]>d[i+2]+30) green++; else if(d[i+2]>d[i]+30) blue++; }
        }
        return JSON.stringify({
          ops,
          tapping: ops.filter(x=>/点击 \\(/.test(x)).length,
          controlLogs: ops.filter(x=>/查看控件|控件节点/.test(x)).length,
          detailHidden: detail.classList.contains('hidden'),
          detailText: detail.innerText.slice(0,120),
          cardHidden: card.classList.contains('hidden'),
          toggleShown: toggle ? toggle.style.display !== 'none' : false,
          selectedRows: document.querySelectorAll('.tree-row.selected').length,
          green, blue
        });
      })()`,
      returnByValue: true,
    });
    return JSON.parse(r.result.value);
  };

  const before = await readState();
  await clickAt(1280, 720);
  await sleep(1200);
  const after = await readState();

  check('浏览模式点击不下发设备操作', after.tapping === before.tapping, `点击日志 ${before.tapping} → ${after.tapping}`);
  check('浏览模式点击会选中控件', after.selectedRows >= 1 && !after.detailHidden, `${after.selectedRows} 行选中`);
  check('侧栏出现属性详情', !after.detailHidden, after.detailText.replace(/\s+/g, ' ').slice(0, 80));
  check('控件树标签下「点击看属性」开关可见', after.toggleShown === true);
  check('控件树标签下浮层属性卡可用', after.cardHidden === false, after.cardHidden ? '未弹出' : '已弹出');
  check('画面上有绿色选中高亮', after.green > 20, `${after.green} 个绿色像素`);
  check('「显示边框」叠加了控件边框', after.blue > 20, `${after.blue} 个蓝色像素`);

  // 切回操作日志 → 点击应真实下发，且不产生任何控件信息
  await ws.send('Runtime.evaluate', {
    expression: `[...document.querySelectorAll('.log-tab')].find(b=>b.dataset.log==='ops').click()`,
  });
  await sleep(600);
  const beforeOps = await readState();
  await clickAt(1280, 720);
  await sleep(1200);
  const afterOps = await readState();
  check('切回操作日志后点击恢复真实操作', afterOps.tapping > beforeOps.tapping, `点击日志 ${beforeOps.tapping} → ${afterOps.tapping}`);
  check('非控件树标签不显示「点击看属性」开关', afterOps.toggleShown === false);
  check('非控件树标签不弹属性卡', afterOps.cardHidden === true);
  check('非控件树标签不写控件日志', afterOps.controlLogs === beforeOps.controlLogs, `控件日志 ${beforeOps.controlLogs} → ${afterOps.controlLogs}`);

  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
} finally {
  await page.close();
}
