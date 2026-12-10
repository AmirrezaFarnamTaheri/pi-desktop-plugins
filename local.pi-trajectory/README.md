# Trajectory 会话轨迹

把 PI-Desktop 会话投影成时序账本的 piplug，移植自 [ktappdev/pi-Trajectory](https://github.com/ktappdev/pi-Trajectory)（pi CLI 的 `/trajectory` 扩展 + 独立 HTTP 检查器）。


> **English** — Projects the PI-Desktop conversation you are viewing into a timing-aware ledger: a paged record table, a tool-concurrency timeline and an inspector. Read-only, local, replay-only. The panel, tab title, command and plugin metadata follow the app language; see **语言 / Languages** below.
## 与上游的差别

| | 上游（pi CLI 包） | 本插件（piplug） |
| --- | --- | --- |
| 服务端 | 独立 HTTP 服务，`127.0.0.1:8787`（Vite + API） | 无服务，投影在插件进程内完成 |
| 数据来源 | 直接解析 `~/.pi/agent/sessions/*.jsonl` | 宿主会话 API + 会话日志（workbench 内存日志 / 原生 JSONL）双读 |
| 打开方式 | `/trajectory` 斜杠命令开浏览器 | 右侧工作面板页签 / 侧边栏页签 / `trajectory.openView` 命令 |
| UI | 浏览器全宽页面（React + Vite） | 同一份 HTML，停靠与侧边栏页签共用（原生 DOM，无构建步骤） |

## 数据来源

两条路并用，互相补足：

1. **宿主 API**（`pi.session.list/get/listMessages`、`pi.usage.listTurns`）——权威的消息序列、归属关系与逐轮 token 计数。
2. **会话日志**（宿主 API 不投影的字段：逐条消息的 `meta.usage`、`meta.responseDurationMs`、`meta.modelId/providerId`、工具块的 `durationMs`/`args`/`result`、`type: "compaction"` 压缩记录、`meta.modelSystem`（prompt 解剖，含 `sections` 分段）、`meta.error`、`meta.agentName`）。日志有两种形态，按运行时选：workbench 宿主把它放在内存里（`pi.session.getLog` / `.getLogStamp`），原生宿主只写 `<数据目录>/sessions/<会话 id>.jsonl`（`lib/jsonl.js`，数据目录来自 `pi.plugin.getDataPath()`，未应答时回落到 `~/.pi-desktop/sessions`；只读，增量读取）。

任一侧缺失都能工作：日志读不到时自动退回宿主 API，并在面板上说明。

## 功能

- **只显示当前会话**：这个视图永远只投影一个对话——你正在看的那个。没有会话选择器，看不到其他对话，标题只出现一次，副行是消息数与来源。
- **自动开启轨迹（常开）**：打开任意对话时自动在右侧面板展示该对话的轨迹；在侧边栏切换对话时自动跟随。没有开关，也不需要手动点。
- **显式指定会话**：`Trajectory: 在右侧面板打开会话轨迹` 命令用 `pi.ui.revealView({location})` 指定当前会话（`?piViewOpen=` 与 `view:open`，payload 形如 `{ path }`）。
- **工具分组**：连续的同名工具调用（中间没有其他工具）合并为一个块，标注 `Read ×60`，点击展开可逐条查看每次调用的耗时与起止时间，每条都能跳到账本里的对应记录。
- **并发可视化**：工具轨道按每次调用的真实 [发起, 发起+耗时] 绘制，同时进行的调用分占不同行。并发读取 N 个文件会显示为 N 条并行轨道、在同一刻结束，而不是突然多出几行。
- **三泳道时间线**：输入 / 模型 / 工具投影到同一条序列，点方块跳到对应记录
- **虚拟化账本**：只渲染视口内若干行，支持关键词过滤；工具行直接显示耗时（如 `Bash · success · 1.5s`）
- **检查器**：记录详情、工具入参/出参/耗时、本条消息用量（输入/输出/缓存读/缓存写/推理）、所属轮次用量、思考、错误、内容，以及 Prompt 解剖（快照、长度、各分段）
- **压缩记录**：`compaction` 行按时间顺序插入账本

## 已知边界

1. **逐条耗时来自 JSONL**，不是宿主 API；JSONL 不可读时会退回逐轮统计。
2. **没有分支树**：上游用 `buildContextEntries` 取活跃分支；宿主 API 返回扁平消息序列。
3. **内容可能被截断**：宿主按 `contentLimit` 截断（上限 512 KiB），截断时检查器会注明。
4. **时间戳不可解析时保留 `null`**，不再落到 epoch 0：这类记录排在账本末尾（时间线不画，因为无法定位），页脚才不会出现一条 1970 年的压缩记录。

## 刷新策略

事件驱动优先，轮询只做兜底：

| 触发 | 行为 |
| --- | --- |
| `session:turnEnded` | 主信号。一轮结束立即重投影，`reason` 区分 completed/cancelled/error |
| `session:modelChanged` | 模型切换会影响后续记录，重投影 |
| `session:activated` | 切换会话时重投影 |
| 可见性兜底 | 页签可见且空闲 ≥1.5s 时，每 **800ms** 用 `traj.stamp` 探一次会话日志的 size/mtime（workbench 走 `getLogStamp`，原生走文件 `stat`）；真变了才重投影 |

探测本身不做解析：workbench 读一次内存里的修订号，原生只做一次 `stat`；只有日志真的增长才重新投影，所以 800ms 的频率不会造成无谓重绘。页签不可见时完全暂停。

### 通道 / Channels

| 通道（视图 → `onPanelInvoke`） | 载荷 | 返回 |
| --- | --- | --- |
| `traj.snapshot` | `{ sessionId }` | 投影：`header` / `records`（每行只带 `summary`，正文不随快照发送）/ `turns` / `totals` / `notes` / `stamp` / `truncated` / `pageSize`；未知或已删除的会话以 `NOT_FOUND` 拒绝 |
| `traj.record` | `{ sessionId, recordId }` | 选中记录的完整文本：`content` / `thinking` / `tool.args` / `tool.result` / 生效的 `prompt`（含 `sections`）；每个字段硬上限 20 000 字符，超出以 `*Truncated` 标记 |
| `traj.stamp` | `{ sessionId }` | `{ sessionId, stamp: { size, mtimeMs } \| null }`——视图读 `result.stamp`，不是 `result.size` |

### 分页

一个页面只展示一页记录（默认 250 条）。**时间线只覆盖当前页的时间范围**，否则长会话里每个块都会小于 1 像素、无法点中。翻页不重新读取文件；会话文件本身也只在**追加**时增量读取（`lib/jsonl.js` 按 `{size, mtimeMs}` 缓存字节偏移与已解析条目，文件没变时不重读、不重解析）。

## 已知限制：没有实时流

pi *只在*一条消息或一次工具调用**完成时**才向 JSONL 追加一整行（实测 904 条消息 id 无重复、3282 次工具调用全部带 `durationMs`/`completedAt`、`meta.status` 只有 `complete`）。因此：

- 助手正在生成的文字、正在执行的工具，都**还没有**落盘，插件读不到；
- 实时增量只存在于宿主渲染进程内部的 agent 事件通道（`agentMessage`），不经过插件桥，插件视图无法订阅，且声明 `agent.extension` 也不能把渲染事件转成视图事件；
- 所以刷新能做到“每完成一条就尽快出现”，但做不到“逐 token / 执行中进度”。

## 权限

| 权限 | 用途 |
| --- | --- |
| `ui.view` | 右侧工作面板页签 |
| `session.read.all` | 读取任意会话的标题与消息历史（高风险，安装时需明确授权） |
| `usage.read` | 逐轮 token 计数 |
| `fs.read` | 声明读取会话 JSONL 的意图；实际读取走插件进程内的 Node `fs` |

`fs.read` 会让 `PluginCheck` 报 "declared but never calls fs.readText"——这是准确的：宿主 `pi.fs.*` 只接受工作区相对路径，读不到应用数据目录下的会话文件，所以这里用原生 `fs`。路径限制由 `lib/jsonl.js` 自己实现：拒绝 `..` 与路径分隔符，解析后仍必须落在 `<数据目录>/sessions/` 内（`pi.plugin.getDataPath()`，宿主未应答时回落到 `~/.pi-desktop/sessions`）。

只读：不写入任何文件、不控制运行中的 agent、无网络访问。

## 语言 / Languages

界面跟随应用语言，只做两种：**简体中文（`zh-*`）** 与 **English（其余全部）**。

| 部分 | 由谁本地化 |
| --- | --- |
| 面板内全部文案 | 插件自己：[`views/messages.js`](views/messages.js) 两张词条表 + `t()`；locale 取自 `app.getAppearance().locale`，并监听 `appearance:changed` 即时重渲染（页码、过滤词、展开的工具分组全部保留） |
| 页签标题 | 宿主：`contributes.views[].title` 写成 `{ "en": …, "zh-CN": … }` |
| 插件名 / 描述 / 安全说明 | 宿主：`manifest.i18n[locale]` |
| 命令标题 | 插件进程：`onLoad` 里按 `pi.app.getLocale()` 选字符串（宿主要求 `command.title` 必须是纯字符串） |
| **设置项标题 / 说明** | **无法真正本地化**：宿主校验器强制 `setting.title` 为纯字符串（写对象会被 `PluginCheck` 拒收），因此写成双语单串 `每页记录数 / Page size` |

加词条：在 `views/messages.js` 两张表里各加同名 key（英文有复数时加 `_one` / `_other`），代码里用 `t("your.key", { n })` 或 `tn("your.key", n)`。两张表的 key 集合必须一致；缺 key 会回退到 zh-CN，而不是把 key 显示出来。

**不翻译的东西**：会话标题、消息正文、工具名、模型名、入参/出参——那是用户数据，翻译了反而无法与账本原文对照。

## 设置

| 键 | 设置页显示（双语单串） | 含义 | 默认 |
| --- | --- | --- | --- |
| `pageSize` | `每页记录数 / Page size` | 每页显示多少条记录（50–500）；分页后时间线只覆盖当前页的时间范围 | 250 |
| `maxMessages` | `最多读取消息数 / Max messages` | 整个会话最多读取多少条消息（100–10000）；超出会截断并在顶部提示 | 5000 |
| `autoReveal` | `Auto-open panel / 自动打开面板` | 切换到某个会话时是否自动在右栏打开轨迹面板；关闭后仍可用命令与页签入口 | 开 |

## 开发

```powershell
node --check main.js
node --check lib/jsonl.js
node --check views/messages.js
node --check views/trajectory.js
```

校验与打包请用 PI-Desktop 的 `PluginCheck` / `PluginPack`（`.piplug` 必须是 store-only zip，普通压缩包会被拒绝）。开发加载指向本目录，保存即热重载；**放宽 `permissions` 必须重新加载插件**，热重载不会偷偷授予新权限。

### 两个容易再犯的坑

- 视图脚本里不要在顶层用 `const location` / `const name` 之类与浏览器只读全局同名的绑定——那会让整份脚本抛 `SyntaxError` 且**一行都不执行**，而用 `new Function()` 做的语法校验发现不了。
- 宿主传给视图的 `piViewOpen` 是**纯字符串**（`url.searchParams.set` 直传），不是 JSON；`view:open` 推送的 payload 是 `{ path }`。
- **别假设视图知道自己该看哪个会话**：点页签时没有任何 subject，必须主动调 `session.getActive` 并订阅 `session:activated`。只读会话列表就收工，用户会看到全部对话。
