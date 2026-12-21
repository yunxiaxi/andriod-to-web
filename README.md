# ADB 设备投屏（本机网页）

把通过 USB / 无线连接的 Android 设备画面，**以 30fps 实时显示**在本机浏览器里，并支持在网页上点击、滑动、按键、输入文本。

```
Android 设备 ──ADB──► 本机 Node 服务 ──WebSocket──► 浏览器
  MediaCodec 硬件编码        独占持流 + 扇出        WebCodecs 解码 + canvas
  H.264 1080p@30fps          参数集/GOP 缓存        点击坐标换算 → input 注入
```

![界面预览](docs/screenshot-video.png)

## 延迟：实测拆解

用内置探针测「发出命令 → 画面真的变」（`?probe=1`，或 `node tests/cdp-probe.mjs`）：

```bash
node tests/cdp-probe.mjs "http://127.0.0.1:7788/?probe=1" 50000 'js:JSON.stringify(window.__probe.result)'
```

本机实测（Redmi 24122RKC7C，488×1080@90fps，GPU 浏览器）：

| 环节 | 耗时 | 说明 |
|---|---|---|
| 浏览器解码 + 绘制（服务端发出→画到屏幕） | **3~5 ms** | 帧头带服务端发送时间戳，可直接测 |
| adb 命令往返（注入 `input tap`） | **35~40 ms** | 主要花在设备端 input 服务，不是连接建立 |
| 设备侧 UI 过渡 + 合成 + 编码捕获 | **~280 ms** | HOME 回桌面的过渡动画等，不在我们链路内 |
| **端到端（命令 → 看到变化）** | **约 320~340 ms** | |

几个结论（都是实测，不是估算）：

- **我们这条链路（服务端→浏览器→屏幕）只占 4~17ms**，已经没有多少可压的了；
- 端到端的大头是 **Android 自己的界面过渡动画**：换成 480 宽（编码负载降 4 倍）测，
  端到端反而没变快（342ms vs 327ms），说明瓶颈不在编码；
- `input tap` 的 35ms 主要耗在设备端 input 服务，改成持久 shell 通道只省 3~5ms，
  不值得牺牲可靠性，所以保留「一条命令一个连接」；
- **一定要在真实浏览器测**：headless 加 `--disable-gpu` 时 1080p60 纯软解会让解码队列积压，
  测出的延迟虚高到 300ms+（那是软解排队，不是链路延迟）。

真正能进一步降延迟的手段在设备侧 / 编码侧，不在网页侧：

- 让被控界面少用过渡动画（对自家 App 可行，对系统 UI 不行）；
- 用支持更低编码延迟的硬件编码器（本机是 `OMX.hisi.video.encoder.avc`）；
- 换 90/120Hz 面板设备，帧间隔从 16.7ms 降到 11.1/8.3ms，边际改善。

## 帧率上限：取决于面板刷新率

实测（边滚动边测，目标值 → 实际值）：

| 设备 | 30 | 60 | 90 | 120 |
|---|---|---|---|---|
| 华为 AMSD-L42P26（**60Hz** 面板） | 30.0 | 56~60 | 59.6（封顶） | — |
| Redmi 24122RKC7C（**120Hz** 面板） | — | 60.0 | **89.1** | 89.2（默认 90Hz 模式） |

看面板有什么档位：

```bash
adb shell dumpsys display | grep -o 'fps=[0-9.]*' | sort -u
adb shell dumpsys SurfaceFlinger | grep -i peak-refresh-rate
```

华为那台只有一个 `fps=60.000004` 的模式、`alternativeRefreshRates=[]`，所以 90 只能是 59.6；
换到 Redmi（有 60/90/120 三档）后 90fps 直接跑满 89.1，120 因为默认显示模式是 90Hz 而封在 89。
**软件侧不用改**——选多少它就跑多少，跑不满就是面板上限。

帧率越高越吃带宽：30fps 给 4Mbps，60 给 8M，90 给 12M，更高 16M（可 URL 里 `bitrate=` 覆盖）。

## 快速开始

```bash
adb devices          # 确认设备在线（手机需开启 USB 调试并授权）
cd adb-web
npm start            # Windows 也可双击 start.cmd
```

浏览器打开 **http://127.0.0.1:7788** —— 只有一台在线设备时自动选中开播。

## 两种模式

| 模式 | 原理 | 实测帧率 | 适用 |
|---|---|---|---|
| **流畅（视频）** 默认 | scrcpy-server 用 MediaCodec 硬件编码 H.264，浏览器 WebCodecs 解码 | **60 fps**（面板上限），约 4.6 Mbps | 日常投屏、演示 |
| 兼容（截图） | `screencap` 原始帧 + 设备端 gzip，Node 侧缩放编码 PNG | 约 3 fps | 视频通道不可用时的兜底 |

视频模式在一次解码失败时会自动降级到截图模式，并在日志里说明原因。
切换清晰度/帧率会**真正重启编码流**（scrcpy 的 `max_fps`/`max_size`/`bitrate` 只在启动时生效），
多浏览器同时看时按**最大**帧率编码。

## 功能

| 区域 | 能力 |
|---|---|
| 左侧 | 设备列表（机型/序列号/状态），2.5 秒轮询，掉线自动断开 |
| 中间 | 实时画面 + 手势（见下表） |
| 工具栏 | 返回/桌面/多任务/电源/唤醒；模式、清晰度 480~1440、帧率 8~120 |
| 右侧 | 文本输入（ASCII 直发，中文走 ADBKeyboard）、日志（操作 / 应用两个标签） |
| 顶部 | 机型、Android 版本、分辨率、DPI |

### 手势

| 网页操作 | 设备侧动作 | 实现 |
|---|---|---|
| 单击 | `input tap X Y` | 抬手时一次成型，最快最稳 |
| 按住 0.7 秒以上不动 | `input swipe X Y X Y <duration>` | 长按 |
| **按住拖动** | `input motionevent DOWN/MOVE…/UP` | **实时触摸流**，画面跟着手指走 |
| 快速划过 | `input swipe X1 Y1 X2 Y2 <duration>` | 用实际按住时长当 swipe 时长 |
| 滚轮 | 上下 `swipe` | 一次滚动半屏 |
| 键盘（勾选「键盘透传」） | `input keyevent` | Esc=返回、方向键=DPAD 等 |

**为什么要分两条路**：点击/长按/快滑用一次成型的 `input tap|swipe` 最可靠；
而拖拽（拖图标、拖进度条、慢慢滚列表）必须下发**连续的移动事件**，
否则拖动过程中设备端毫无反应。判据是「位移 > 10px 且按住超过 120ms」才升级成实时拖拽，
所以「一甩而过」仍然是 swipe，不会变成慢拖。

实时拖拽走**常驻 shell 通道**（fire-and-forget）：设备端单条 `input motionevent` 约 26ms，
这条通道把每条命令的握手成本从 ~15ms 降到 0，前端按 26ms 节流下发，跟手且不打满设备 CPU。
连接断开时服务端会补一个 `UP`，避免手势悬着。

画面上有蓝色指示圈和拖拽轨迹（画在独立浮层，不污染镜像画面）。

### 浏览模式（控件树标签）与 uiautomatorviewer 一致的操作方式

**控件相关的功能只在「控件树」标签下生效**；其他标签（操作日志/应用日志）里点击就是纯操作，
不弹属性卡、不写控件日志、工具栏也不显示「点击看属性」开关。

**在「控件树」标签下，点画面只查控件，不会操作设备**（这是和普通模式最大的区别）：

| 位置 | 行为 |
|---|---|
| 画面任意位置点击 | **只选中/查看**该处控件，不下发任何 input；拖动也只是查看 |
| 侧栏节点行 | 点击 = 选中（高亮边框 + 属性详情 + 树里同步选中） |
| 详情区的「在设备上点击它」 | **显式**操作按钮，只有点它才会真的点设备 |
| 切回 操作日志 / 应用日志 | 恢复普通模式：点击即操作设备（并弹出属性卡） |

uiautomatorviewer 式的功能对应：

| uiautomatorviewer | 本工具 |
|---|---|
| 截图上叠加所有节点边框 | `显示边框`（默认开，蓝色细框） |
| 选中节点高亮 | 绿色框 + 树里绿色选中行 |
| 左侧树形结构 | 可折叠树（▾/▸），支持 `展开/折叠` 全部、按 text/id/class 过滤、只看可点 |
| 右下节点属性明细 | 侧栏详情：class / text / desc / id / package / bounds / 尺寸 / 可点击 / 可滚动 / 启用 / 选中 / 层级 |
| 鼠标位置坐标 | 画面上移动时显示「指针设备坐标」 |
| Dump / 刷新 | `刷新` 按钮（也会在每次操作后自动刷新） |

> 切标签会改变右侧面板内容，画面需要重新等比适配（`requestAnimationFrame → fitCanvas`）；
> 另外注意 `.screen-wrap` 是**水平 flex** 容器，状态栏必须是它的兄弟节点——
> 一旦被误嵌进容器里，会被当成一行里的第二块挤出右侧，表现为「画面被裁 + 出现横向滚动条」。

操作模式（非控件树标签）下，`点击看属性` 勾选后点画面会在右上角弹**浮层属性卡**，
并在画面上用绿框标出该控件；支持 `复制` 和 `×`/`Esc` 关闭。

### 控件树（UI 层级）实时面板

右侧第三个标签「控件树」展示当前画面的无障碍层级，并**跟随界面变化自动刷新**：

- 数据源：`uiautomator dump` 导出的 XML（Android 官方层级），解析成树；
- 每行显示：类名 / text 或 content-desc / resource-id / bounds，**可点节点前有绿点**；
- **点某一行 = 在设备上点该控件中心**（用 nodes 的 bounds 中心，走设备坐标）；
- 支持按 text / id / class 过滤，以及「只看可点」；
- 顶部显示节点数、更新时间、单次抓取耗时；有 `刷新` 按钮强制抓一次。

实现要点（`server/ui-tree.js`）：

| 机制 | 说明 |
|---|---|
| 按需轮询 | 只有存在订阅者（即打开了该标签）才轮询，关掉即停，不白耗设备性能 |
| 内容哈希去重 | 用 **md5(树 JSON)** 判断变化，界面不变不推送（用「节点数+长度」拼 hash 会撞车，导致界面变了却不刷新） |
| 输入后加速 | 点击/滑动等操作后立刻触发一次刷新，比等下一轮轮询更快 |
| 先删后抓 | 抓之前 `rm` 掉旧的 xml —— 否则 dump 失败时会 `cat` 到上次的旧文件，表现为「界面变了树不变」 |
| 单飞保护 | 同一时刻只允许一个 dump 在跑（`uiautomator` 本身很慢，约 2 秒/次） |

HTTP 接口（强制抓一次新的）：`GET /api/devices/:serial/ui-tree`

> 提示：自绘 UI（Compose/Flutter/Unity/游戏）在无障碍树里节点很少、甚至只有容器，
> 这是应用本身没有暴露语义导致的，不是抓取失败。

### 日志分两个标签（操作 / 应用）

- **操作日志**：你做的事 + 设备上发生的事，每条带来源标签
  - `网页端`（蓝色）：网页上的点击、长按、拖拽、滑动、滚轮、按键、发送文本、切清晰度/帧率/模式、刷新设备；
  - `设备端`（橙色）：**真实发生在设备屏幕上的触摸**（手指/触控笔），由 `getevent` 读取触摸屏原始事件识别；
- **应用日志**：应用自身状态——连接/断开、握手、解码器就绪、视频通道错误、设备刷新、探针结果等。

不在当前标签时右侧会显示**未读条数角标**，`清空` 只清当前标签。
代码里用 `logOp(msg)` 写网页端操作、`logDevice(msg)` 写设备端事件、`log(msg)` 写应用日志。

**设备端事件为什么不会和网页端重复**：`adb shell input tap` 这类注入走的是 InputManager，
**不经过 `/dev/input`**，所以 `getevent` 只会看到真正的物理触摸 —— 天然没有回声，不需要去重。

设备端触摸会在画面上闪一个**橙色标记**（和网页端的蓝色标记区分），一眼能看出"是手机被点了"还是"是我点了网页"。
实测（Android 13 车机）：`/dev/input/event0`，MT protocol B，坐标范围 0..2559/0..1439，shell 属 input 组可直接读。
连续触摸会限流到 **6 条/秒**，避免刷屏。

## 实现要点（都是实测踩出来的）

1. **不 spawn `adb.exe` 跑命令，直接说 ADB 协议**
   Node 连 `127.0.0.1:5037`，发 `host:transport:<serial>` + `exec:<命令>`。
   省掉每帧一次进程启动开销，也没有 Windows 下 shell 吞引号 / CRLF 破坏二进制的问题。
   adb server 没在跑时才会用一次 `adb start-server`，且**连不上会自动重启再重试**。

2. **视频通道的关键约束**（`server/video.js`）
   - scrcpy-server **只服务一个客户端**，客户端断开它自己就退出 →
     所以由服务端独占持流（长连接 `exec:` 保活），再把包扇出给所有浏览器；
   - `tunnel_forward=true` 时设备侧 **listen**，配合 `host-serial:<serial>:forward:tcp:N;localabstract:scrcpy_xxxxxxxx` 取流；
   - **`adb forward` 会先接受 TCP 再去连设备端抽象 socket**，设备端还没 bind 时
     能「连上」然后立刻关闭 —— 必须**等到真有数据**才算连接成功，否则偶发黑屏；
   - **视频头有两种形态，必须自适应**（对照 scrcpy 2.4 的 `Streamer.java`）：
     `codec(4)+width(4)+height(4)` 共 12 字节，或 `deviceName(64)+codec(4)+width(4)+height(4)` 共 76 字节。
     只按其中一种解析，换台设备就会把宽高读成天文数字；
   - 包头是 `ptsAndFlags(8)+size(4)`，**bit63 = 配置包、bit62 = 关键帧**（不是我们自己猜的 NAL 扫描）；
   - 华为和小米都会在几十秒内清掉 `/sdcard/Download`、`/data/local/tmp` 里的未知文件，
     所以**每次起流都现推一份 jar 到唯一路径**（69KB，几十毫秒），不做长期缓存；
   - `CLASSPATH=` 前缀不生效，必须写成 `export CLASSPATH=...;`，否则 app_process
     报 `ClassNotFoundException` 并 SIGABRT（logcat 里能看到）；
   - 停流要按 `scid` 精确 `pkill -f "scid=xxxxxxxx"`，否则残留 server 继续占着编码器。

3. **二进制帧格式统一**：`[pts(8B)][flags(1B)][annexb payload]`，
   flags bit0=关键帧、bit1=纯参数集（SPS/PPS）。
   之前给新订阅者补发的 SPS/PPS 没带包头，前端按包头解析直接错乱 —— 这是后来修掉的一个真 bug。

4. **WebCodecs 解码：用 avcC + AVCC，不用 annexb**
   这是修「频繁切换画面就花屏」的核心。
   - annexb 依赖「关键帧自带 SPS/PPS」，而 scrcpy **只在流开始时发一次参数集**；
     任何一次重同步/重连把时序错开，关键帧就缺参数集，解码器**静默不出图**（黑屏/花屏）；
   - 现在服务端把 SPS/PPS 用 base64 随 `video-config` 一起下发，浏览器组出 avcC 作为
     `description`，之后每帧按 AVCC（4 字节长度前缀）喂——参数集不再是运行时依赖；
   - 另外三个坑：pts 是 64 位**有符号**（可能 -1 或超出安全整数，需兜底）；
     `configure()` 后必须先喂关键帧；**积压时不能逐帧丢**（P/B 帧互相参考，丢一帧后面全错），
     要整体 reset 重同步到下一个关键帧。

5. **流重启时旧 socket 的残留必须丢掉**
   切换清晰度/帧率/模式会重建编码流，旧 socket 可能还在吐数据。
   不拦的话这些包会被打上新 `streamId` 发给浏览器，客户端拿旧流的帧喂新解码器 —— 又是花屏。
   现在：`streamId` 随 `video-config` 下发、每帧携带，服务端也按 socket 代际过滤。

6. **补发 GOP 只能取「关键帧 + 其后连续若干帧」**
   整段 GOP（200+ 帧）一次性灌过去会把浏览器解码队列顶爆；
   但也不能从中间挑几帧拼接——参考链断了照样花屏。现在固定只补关键帧起连续 16 帧。

7. **静止画面下没有帧 = 正常**
   scrcpy 只在画面变化时编码。所以「画面不动时帧率为 0」不是卡死；
   自愈看门狗也按时间驱动（不能靠帧驱动，否则静止画面下永远不会触发）。

5. **静止画面不重复编码**：scrcpy 只在画面变化时出帧，所以静止时帧率接近 0 是**正常且省带宽**的行为，
   不是卡住。动起来（滚动列表、动画）就是满帧。

6. **两处会直接让服务退出的坑**
   - `EventEmitter` 的 `'error'` 事件**没有监听者会直接抛出**，加上 `this.on('error', () => {})` 兜住，
     否则设备端 encoder 一异常整个 Node 进程就没了；
   - scrcpy 的抽象 socket 名默认是 `scrcpy`，上一个 server 还没退场时新 server 抢不到 bind 会自杀。
     所以每路流都带随机 `scid`（socket 名变成 `scrcpy_xxxxxxxx`），重启时也换一个新的。

6. **PNG 自己编码**（截图模式）：`zlib` + Sub 滤波，不引 sharp 等原生依赖。

7. **坐标要分清两套空间：帧坐标 vs 设备坐标**
   - **帧坐标**（canvas 像素，如 1080×608）：画手势圆圈、算位移、定位浮层都用它；
   - **设备坐标**（真实像素，如 2560×1440）：只有下发 `input tap/swipe/motionevent` 时才用；
   - 换算只发生在下发那一刻：`设备坐标 = 帧内坐标 / 帧尺寸 × 设备尺寸`
     （设备尺寸取 `wm size`，按横竖屏方向匹配轴）。

   这两个空间**混用就会出错**，而且两种错法现象不同：
   - 拿帧坐标直接下发 → 点击落在目标的 1/2.37 处（「点了 A 打开 B」）；
   - 拿设备坐标去画浮层 → **圆圈显示的位置和你按下的位置对不上**（本轮修的正是这个）。

   现在服务端把设备分辨率随 `video-config` 一起下发，前端不再依赖额外请求；
   万一手头没有设备分辨率，会**跳过这次点击并提示重试**，绝不退回帧坐标悄悄点偏。
   实测：按在画布 (270,243) 帧坐标处 → 浮层圆圈质心正好 (270,243)、下发的设备坐标 (640,576)，
   两者指向同一个屏幕点；设备端也确认点击命中目标元素。

8. **画面比例由 JS 精确计算，不交给 CSS**
   把 canvas 放进 flex 容器里再靠 `max-width/max-height` 约束，会被
   `align-items: stretch` 拉伸——手机竖屏画面就会被压扁（真实踩过）。
   现在 `fitCanvas()` 按帧的宽高比算出显示尺寸并显式写 `style.width/height`：
   `scale = min(容器宽/帧宽, 容器高/帧高)`，容器变化时（ResizeObserver + 周期自愈）重算。
   实测 488×1080 的帧在浏览器里显示为 237×526，长宽比误差 0.13%。

## 实测数据（华为 AMSD-L42P26，1920×1080，Android 12）

| 指标 | 数值 |
|---|---|
| 视频帧率（画面有变化时） | **30.0 fps** |
| 码率 | 1.4 ~ 2.1 Mbps |
| 解码错误 | 0 |
| 视频模式延迟 | 约 100~200 ms |
| 截图模式单帧 | 抓帧 170ms + gzip 80ms + 传输 80ms + 编码 35ms ≈ 330ms（≈3fps） |

## HTTP / WS 接口

```
GET  /api/health                        → { ok, adb, adbVersion, hubs, video, keys }
GET  /api/devices                       → { devices: [{ serial, state, model, ... }] }
GET  /api/devices/:serial/info          → { info, capabilities }
GET  /api/devices/:serial/snapshot?width=720   → image/png（单帧）
POST /api/devices/:serial/input         → { action: 'tap'|'swipe'|'longPress'|'key'|'text', ... }
                                         → { action:'touch', phase:'down'|'move'|'up', x, y }  实时拖拽
GET  /api/report                        → 前端自报的解码健康度（帧数/码率/错误数）
POST /api/report                        → 前端定期上报
POST /api/debug/device-event            → 注入一条「设备端事件」（仅本机，用于验证/演示链路）

WS   /ws?serial=X&mode=video&width=1080&fps=30
     ← 文本 { type:'hello'|'video-config'|'meta'|'stats'|'video-error' }
     ← 二进制视频帧 [pts(8)][flags(1)][annexb]
     → { type:'input', id, payload } / { type:'config', ... }

WS   /ws?serial=X&mode=frames&width=720&fps=8      （截图模式，二进制为 PNG）
```

命令行注入示例：

```bash
curl -X POST http://127.0.0.1:7788/api/devices/<serial>/input \
  -H "content-type: application/json" \
  -d '{"action":"tap","x":960,"y":540}'
```

## 安全

默认只绑 `127.0.0.1`。**能调 ADB 输入就等于能远程操作这台手机**，
要开给局域网必须先加 token 校验，不要直接 `HOST=0.0.0.0`。

## 目录

```
adb-web/
├─ package.json           # npm start / test / test:unit / test:e2e / test:ui
├─ start.cmd              # Windows 启动（先 adb start-server 再起服务）
├─ .tools/scrcpy-server-v2.4   # 设备端编码 jar（启动时自动校验并推送）
├─ server/
│  ├─ adb.js              # ADB 协议客户端（transport / exec / forward / 长连接）
│  ├─ video.js            # scrcpy 视频流、GOP 缓存、关键帧/参数集、扇出
│  ├─ stream.js / png.js  # 截图兜底通道与零依赖 PNG 编码
│  ├─ input.js            # tap / swipe / key / text / 实时拖拽
│  ├─ device-events.js    # getevent 物理触摸监听
│  ├─ ui-tree.js          # uiautomator dump、实时控件树、坐标命中查询
│  ├─ ws.js               # 极简 WebSocket 服务端（单缓冲区编帧）
│  └─ index.js            # HTTP 路由 + 静态资源 + WS 升级
├─ web/
│  ├─ app.js              # 页面、手势、WebCodecs 播放器、控件树交互
│  ├─ codec.js            # annexb/AVCC 转换与 avcC（独立可单测）
│  ├─ index.html / style.css
├─ docs/                  # 界面截图
└─ tests/
   ├─ run-all.mjs         # 分组测试入口（unit / e2e / ui / all）
   ├─ lib/cdp.mjs         # 共用 CDP Chrome 驱动，避免每个测试重复握手代码
   ├─ codec.mjs           # 码流工具单测
   ├─ frontend-smoke.mjs  # DOM 桩里真实跑前端逻辑
   ├─ touch-parser.mjs    # 设备触摸解析
   ├─ e2e.mjs / video-e2e.mjs / keyframe-check.mjs
   ├─ ui-tree-e2e.mjs / inspector-e2e.mjs / browse-mode-e2e.mjs
   ├─ ring-position.mjs / tap-mapping.mjs / click-e2e.mjs
   ├─ dom-check.mjs        # id/选择器/静态资源一致性
   ├─ switch-stress.mjs   # 快速切画面压力测试
   └─ dev/                # 基准与诊断脚本（非默认回归）
```

## 性能与工程整理（v1.1）

- **视频服务端**：普通 P 帧不再整包扫描 NAL（包头 key/config + 首个 NAL 足够判断）；
  GOP 缓存同时限制帧数和 **12MB** 字节数；scrcpy jar 的 MD5/内容只读取一次。
- **WebSocket 编帧**：头部与 payload 一次分配、一次拷贝，不再 `alloc header + concat`。
- **浏览器解码**：`web/codec.js` 独立出来，annexb/AVCC 转换与 avcC 组装可单独单测。
- **状态栏限频**：解码仍按帧进行，但状态栏 DOM 更新限制为 **4Hz**，不再 60/120fps 每帧写 DOM。
- **控件树**：内容 JSON 只序列化一次，内容哈希和 WS 广播共用；只有订阅时才轮询。
- **测试工程**：公共 CDP 驱动收敛到 `tests/lib/cdp.mjs`；`tests/dev/` 只放基准与诊断脚本；
  新增 `tests/run-all.mjs` 和 npm 测试分组。

## 自测

```bash
npm run test:unit            # 纯本地，2 秒左右，不需要设备/服务
npm run test:e2e             # 需要服务已启动 + 设备在线
npm run test:ui              # 需要服务 + 设备 + 本机 Chrome
npm test                     # 全部

# 也可指定设备
node tests/run-all.mjs all d87c5cf2
```

## 中文输入

设备需安装 [ADBKeyboard](https://github.com/senzhk/ADBKeyBoard)（`com.android.adbkeyboard`）。
未安装时只能发 ASCII 文本，服务端会返回 `no-ime` 明确提示。

## 已知限制

- 视频通道依赖 MediaCodec H.264 编码器；个别设备若无可用编码器，会自动回退截图模式。
- jar 每次启动推送到 `/data/local/tmp/scrcpy-<scid>.jar`（约 70KB），停止服务可用 `rm` 清理。
- 同一台设备只跑一路编码流（scrcpy-server 单客户端限制），多浏览器共享同一路流。
