/**
 * 统一测试入口。
 *
 *   node tests/run-all.mjs unit          # 纯本地：codec / 前端 DOM 桩 / 触摸解析
 *   node tests/run-all.mjs e2e [serial]  # 真机：HTTP/WS/视频/截图/控件树/坐标
 *   node tests/run-all.mjs ui [serial]   # 真机 + 本机 Chrome：手势/浏览模式/属性卡
 *   node tests/run-all.mjs all [serial]  # 全部
 *
 * 需要服务已启动（e2e/ui）：node server/index.js
 */
import { spawnSync } from 'node:child_process';

const group = process.argv[2] || 'all';
const serial = process.argv[3] || process.env.SERIAL || 'd87c5cf2';

const groups = {
  unit: [
    ['tests/codec.mjs'],
    ['tests/frontend-smoke.mjs'],
    ['tests/touch-parser.mjs'],
  ],
  e2e: [
    ['tests/dom-check.mjs'],
    ['tests/e2e.mjs', serial],
    ['tests/video-e2e.mjs', serial],
    ['tests/keyframe-check.mjs', serial, '10'],
    ['tests/ui-tree-e2e.mjs', serial],
    ['tests/tap-mapping.mjs', serial],
    ['tests/ring-position.mjs'],
  ],
  ui: [
    ['tests/browse-mode-e2e.mjs', serial],
    ['tests/inspector-e2e.mjs', serial],
    ['tests/switch-stress.mjs', serial, '8'],
  ],
};

const selected = group === 'all' ? [...groups.unit, ...groups.e2e, ...groups.ui] : groups[group];
if (!selected) {
  console.error('未知测试组：' + group);
  process.exit(2);
}

const started = Date.now();
const failed = [];
for (const [file, ...args] of selected) {
  console.log(`\n\x1b[36m━━ ${file} ${args.join(' ')} ━━\x1b[0m`);
  const r = spawnSync(process.execPath, [file, ...args], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) failed.push(file);
}

console.log(`\n${'='.repeat(52)}`);
console.log(`测试组 ${group}：${selected.length - failed.length}/${selected.length} 个脚本通过，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
if (failed.length) {
  console.error('失败：' + failed.join(', '));
  process.exit(1);
}
