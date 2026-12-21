/**
 * 控件树（UI hierarchy）采集与实时推送。
 *
 * 数据来源：`uiautomator dump` 导出 XML（Android 官方无障碍层级），
 * 比 screencap 慢（本机 300~800ms），所以：
 *   - 只在有订阅者时才轮询；
 *   - 同一时刻只允许一个 dump 在跑；
 *   - 用内容 hash 去重，界面没变就不推送，避免刷屏；
 *   - 收到点击/滑动等输入后立刻触发一次刷新（比等下一轮轮询快）。
 *
 * 注意：部分应用（自绘 UI、游戏、Flutter/Unity 表面）不会暴露节点，
 * 这时树会很小甚至只有根节点，属于正常现象，会如实返回。
 */
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { adbExec, adbText } from './adb.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const XML_PATH = '/sdcard/window_dump.xml';

/** 解析 uiautomator 的 XML（不引第三方依赖，用轻量 tokenizer） */
export function parseUiXml(xml) {
  const root = { tag: 'root', children: [] };
  const stack = [root];
  const re = /<node\b([^>]*?)(\/?)>|<\/node>/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[0] === '</node>') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = m[1] || '';
    const selfClose = m[2] === '/';
    const get = (name) => {
      const r = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
      return r ? r[1] : '';
    };
    const bounds = get('bounds');
    let b = null;
    const bm = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(bounds);
    if (bm) b = [Number(bm[1]), Number(bm[2]), Number(bm[3]), Number(bm[4])];

    const cls = get('class') || '';
    const node = {
      text: get('text'),
      desc: get('content-desc'),
      rid: get('resource-id'),
      cls,
      pkg: get('package'),
      clickable: get('clickable') === 'true',
      enabled: get('enabled') !== 'false',
      checked: get('checked') === 'true',
      scrollable: get('scrollable') === 'true',
      b,
      children: [],
    };
    // 类名太长，只留最后一段（android.widget.TextView → TextView）
    node.short = cls ? cls.split('.').pop() : '';

    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children;
}

/** 精简成前端要用的形状（省带宽，也方便渲染） */
function compact(nodes, depth = 0) {
  const out = [];
  for (const n of nodes) {
    const kids = n.children?.length ? compact(n.children, depth + 1) : null;
    // 完全空且不可点的容器节点折叠掉，避免列表全是无信息的 View
    const hasInfo = n.text || n.desc || n.rid || n.clickable;
    if (!hasInfo && !kids) continue;
    out.push({
      t: n.text || '',
      d: n.desc || '',
      id: n.rid || '',
      c: n.cls || n.short,
      short: n.short,
      pk: n.pkg || '',
      b: n.b,
      k: n.clickable ? 1 : 0,
      s: n.scrollable ? 1 : 0,
      chk: n.checked ? 1 : 0,
      en: n.enabled === false ? 0 : 1,
      depth,
      ch: kids,
    });
  }
  return out;
}

/**
 * 找出包含某点（设备坐标）的**最深**节点，并返回从根到它的路径。
 * 点一层容器里嵌套的小控件时，要的是最里面那个，而不是外面的大 View。
 */
export function findNodeAt(tree, x, y) {
  const path = [];
  let best = null;
  let bestArea = Infinity;

  const walk = (nodes, chain) => {
    for (const n of nodes) {
      if (n.b) {
        const [x1, y1, x2, y2] = n.b;
        const inside = x >= x1 && x <= x2 && y >= y1 && y <= y2;
        if (inside) {
          const area = Math.max(1, (x2 - x1) * (y2 - y1));
          // 更小的面积 = 更精确的那个控件；面积相同则取更深
          if (area < bestArea || (area === bestArea && n.depth > (best?.depth ?? -1))) {
            best = n;
            bestArea = area;
            path.length = 0;
            path.push(...chain, n);
          }
          if (n.ch) walk(n.ch, [...chain, n]);
        }
      }
    }
  };

  walk(tree, []);
  return best ? { node: best, path } : null;
}

function countNodes(nodes) {
  let n = 0;
  for (const x of nodes) {
    n += 1;
    if (x.ch) n += countNodes(x.ch);
  }
  return n;
}

export class UiTreeSource extends EventEmitter {
  constructor(serial, { interval = 1200 } = {}) {
    super();
    this.serial = serial;
    this.interval = interval;
    this.subs = new Set();
    this.running = false;
    this.dumping = false;
    this.timer = null;
    this.hash = '';
    this.tree = null;
    this.count = 0;
    this.dumpMs = 0;
    this.updatedAt = 0;
    this.error = null;
    this.pending = false;
    this.on('error', () => {});
  }

  subscribe(conn) {
    this.subs.add(conn);
    conn.on('close', () => {
      this.subs.delete(conn);
      if (this.subs.size === 0) this.stop();
    });

    if (this.tree) {
      conn.sendJson({
        type: 'ui-tree',
        serial: this.serial,
        tree: this.tree,
        count: this.count,
        updatedAt: this.updatedAt,
        dumpMs: this.dumpMs,
        cached: true,
      });
    }
    if (!this.running) this.start();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#loop();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** 立刻请求刷新一次（输入事件后调用，比等轮询更快） */
  requestRefresh() {
    if (!this.running) return;
    this.pending = true;
  }

  async #loop() {
    while (this.running && this.subs.size > 0) {
      const startedAt = Date.now();
      this.pending = false;
      try {
        await this.#dumpOnce();
      } catch (err) {
        this.error = err?.message || String(err);
        this.#broadcastError(this.error);
      }
      const elapsed = Date.now() - startedAt;
      const wait = Math.max(200, this.interval - elapsed);
      // pending 时缩短等待，尽快反映界面变化
      await new Promise((resolve) => {
        this.timer = setTimeout(resolve, this.pending ? 120 : wait);
      });
    }
    this.running = false;
  }

  async #dumpOnce() {
    if (this.dumping) return;
    this.dumping = true;
    const t0 = Date.now();
    try {
      // 关键：先删旧文件再 dump。之前只 dump 不删，dump 失败时会 cat 到上一次的旧文件，
      // 结果就是「界面变了但树一直不变」（踩过）。
      const out = await adbText(
        this.serial,
        `rm -f ${XML_PATH}; uiautomator dump ${XML_PATH} 2>&1; echo "__DONE__"`,
        { timeout: 25000 },
      );
      if (/ERROR|Exception|no such|Permission/i.test(out) && !/dumped to/i.test(out)) {
        throw new Error(`uiautomator dump 失败：${out.trim().slice(0, 120)}`);
      }
      const xml = await adbText(this.serial, `cat ${XML_PATH}`, { timeout: 20000 });
      this.dumpMs = Date.now() - t0;
      if (!xml.includes('<hierarchy')) {
        throw new Error('uiautomator dump 输出异常（可能界面正在切换）');
      }
      const raw = parseUiXml(xml);
      const tree = compact(raw);
      const count = countNodes(tree);
      // 序列化一次，哈希和广播共用（控件多时每轮少一次全树 JSON.stringify）
      const treeJson = JSON.stringify(tree);
      // 用内容哈希去重：之前用「节点数+长度」拼 hash 会撞车，
      // 不同界面只要数字一样就被判定为没变化，导致界面变了却不刷新。
      const hash = crypto.createHash('md5').update(treeJson).digest('hex');
      // 内容没变就不推送（省带宽、避免前端反复重渲染）
      if (hash === this.hash) {
        this.error = null;
        return;
      }
      this.hash = hash;
      this.tree = tree;
      this.treeJson = treeJson;
      this.count = count;
      this.updatedAt = Date.now();
      this.error = null;
      this.#broadcast();
    } finally {
      this.dumping = false;
    }
  }

  #broadcast() {
    const msg =
      `{"type":"ui-tree","serial":${JSON.stringify(this.serial)},"tree":${this.treeJson || 'null'},` +
      `"count":${this.count},"updatedAt":${this.updatedAt},"dumpMs":${this.dumpMs}}`;
    for (const conn of this.subs) {
      try {
        conn.sendText(msg);
      } catch {
        /* ignore */
      }
    }
  }

  #broadcastError(message) {
    const msg = JSON.stringify({ type: 'ui-tree', serial: this.serial, error: message, updatedAt: Date.now() });
    for (const conn of this.subs) {
      try {
        conn.sendText(msg);
      } catch {
        /* ignore */
      }
    }
  }

  /** 抓一次（跳过缓存，供 HTTP 接口使用） */
  async dumpNow() {
    await this.#dumpOnce();
    return this.snapshot();
  }

  /**
   * 查询某个设备坐标点上的控件。
   * fresh=true 时强制重新 dump（结果最新但慢约 2s）；否则用现有树（快）。
   */
  async nodeAt(x, y, { fresh = false } = {}) {
    if (fresh || !this.tree) {
      if (fresh || !this.tree) await this.#dumpOnce();
    }
    if (!this.tree) return { ok: false, error: this.error || '控件树不可用' };
    const hit = findNodeAt(this.tree, x, y);
    if (!hit) {
      return { ok: true, found: false, x, y, count: this.count, updatedAt: this.updatedAt };
    }
    return {
      ok: true,
      found: true,
      x,
      y,
      node: hit.node,
      // 祖先链（从根到父节点），前端可以展示"这个控件在哪一层"
      path: hit.path.slice(0, -1).map((n) => ({
        c: n.short || n.c,
        id: n.id,
        t: n.t,
        b: n.b,
      })),
      count: this.count,
      updatedAt: this.updatedAt,
      dumpMs: this.dumpMs,
    };
  }

  snapshot() {
    return {
      serial: this.serial,
      subscribers: this.subs.size,
      running: this.running,
      count: this.count,
      updatedAt: this.updatedAt,
      dumpMs: this.dumpMs,
      error: this.error,
      tree: this.tree,
    };
  }
}

const sources = new Map();

export function getUiTreeSource(serial) {
  let s = sources.get(serial);
  if (!s) {
    s = new UiTreeSource(serial, { interval: Number(process.env.UI_TREE_INTERVAL || 1200) });
    sources.set(serial, s);
  }
  return s;
}

export function refreshUiTree(serial) {
  sources.get(serial)?.requestRefresh();
}

export function stopUiTreeSource(serial) {
  const s = sources.get(serial);
  if (!s) return;
  s.stop();
  sources.delete(serial);
}

export function uiTreeSnapshot() {
  return [...sources.values()].map((s) => {
    const snap = s.snapshot();
    delete snap.tree;
    return snap;
  });
}
