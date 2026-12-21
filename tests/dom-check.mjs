/**
 * 前端一致性校验（不需要浏览器）：
 * 1. app.js 里引用的每个 DOM id / 选择器都能在 index.html 里找到；
 * 2. 静态资源通过 HTTP 正常返回且 MIME 正确。
 *
 * 之所以这么查：本机安全策略不允许启动浏览器进程（Chrome/Playwright 都被拒绝），
 * 用静态比对把「id 写错导致整页按钮失灵」这类问题挡掉。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const BASE = process.env.BASE || 'http://127.0.0.1:7788';

const html = await fs.readFile(path.join(WEB, 'index.html'), 'utf8');
const appJs = await fs.readFile(path.join(WEB, 'app.js'), 'utf8');

const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const classes = new Set([...html.matchAll(/\bclass="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// --- 1. app.js 引用的 id ---
const referenced = new Set([
  ...[...appJs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]),
  ...[...appJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]),
]);
const missingIds = [...referenced].filter((id) => !ids.has(id));
check('app.js 引用的 DOM id 全部存在', missingIds.length === 0, missingIds.join(', ') || `${referenced.size} 个 id`);

// --- 2. querySelector 里用到的 class ---
const selectorClasses = [
  ...[...appJs.matchAll(/querySelector\('\.([^']+)'\)/g)].map((m) => m[1]),
  ...[...appJs.matchAll(/querySelectorAll\('\.([^']+)'\)/g)].map((m) => m[1]),
];
const missingClasses = selectorClasses.filter((c) => !classes.has(c));
check('app.js 的 class 选择器全部存在', missingClasses.length === 0, missingClasses.join(', ') || selectorClasses.join(', '));

// --- 3. HTML 里 data-key 的按钮都在后端按键白名单里 ---
const health = await (await fetch(`${BASE}/api/health`)).json();
const serverKeys = new Set(health.keys || []);
const buttonKeys = [...html.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
const badKeys = buttonKeys.filter((k) => !serverKeys.has(k));
check('工具栏按钮的按键名后端都认识', badKeys.length === 0, badKeys.join(', ') || buttonKeys.join(', '));

// --- 4. 静态资源 ---
const assets = [
  ['/', 'text/html'],
  ['/app.js', 'javascript'],
  ['/style.css', 'text/css'],
];
for (const [p, mime] of assets) {
  const r = await fetch(BASE + p);
  const ct = r.headers.get('content-type') || '';
  const body = await r.text();
  check(`GET ${p}`, r.status === 200 && ct.includes(mime) && body.length > 100, `${r.status} ${ct.split(';')[0]} ${body.length}B`);
}

// --- 5. 前端脚本里不应残留调试断点 / 明显语法自杀 ---
check('frontend 无 debugger 残留', !/\bdebugger\b/.test(appJs));

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length ? 1 : 0);
