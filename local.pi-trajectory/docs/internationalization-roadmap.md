# pi-trajectory-piplug internationalization-roadmap（zh-CN / en）

> 范围：**只做简体中文与英文**。不引入第三方 i18n 库，不引入语言包下载机制，不改变现有功能与数据投影逻辑。
> 所有"宿主约束"一节的结论均来自本机 `PI-Desktop\resources\app.asar` 内的校验器与运行时源码，不是推测。

## 实施状态（已落地）

| 项 | 状态 | 落点 |
| --- | --- | --- |
| 面板 UI 全量文案 | ✅ 已完成 | [`views/messages.js`](../views/messages.js)：zh-CN 92 条 / en 98 条（en 多 6 条复数变体）；`views/trajectory.js` 的 `t()` / `tn()`；视图内已无硬编码中文 |
| locale 获取与即时重渲染 | ✅ 已完成 | `pickLocale()` 读 `app.getAppearance().locale`；`appearance:changed` → `renderAll()`，页码 / 过滤词 / 展开分组均保留 |
| `<html lang>` 与静态文案 | ✅ 已完成 | `applyStaticTexts()`；`trajectory.html` 已去掉写死的 `lang`、`title`、`placeholder` |
| 时间 / 数字格式化 | ✅ 已完成 | 显式传 `localeTag()`（`zh-CN` / `en-US`），不再只跟随操作系统 |
| 命令标题 | ✅ 已完成 | `main.js` `onLoad` 按 `pi.app.getLocale()` 选择；zh / en / 仅 appearance 可用 / 全失败→en 四种分支已实测 |
| notes | ✅ 已完成 | 主进程只发 `{ code, params }`，视图侧 `renderNotes()` 出词，清掉了原先中英混排与 truncated 重复 |
| 设置项标题 / 说明 | ⚠️ 受宿主限制 | 宿主强制 `string`，改为双语单串 `每页记录数 / Page size`；写 `{en, "zh-CN"}` 会被 `PluginCheck` 拒收 |
| README | ✅ 已完成 | 新增「语言 / Languages」章节、英文简介，并清掉指向已删除会话选择器的过时条目 |

未实施、仍存在的边界：

- 繁体中文（`zh-TW` / `zh-HK`）按「`zh*` 一律 zh-CN」的规则落到简体，而不是英文。
- `docs/internationalization-roadmap.md` 文件名非 ASCII，且随插件根目录一起被 `PluginPack` 打进包里（zip 未置 UTF-8 标志位，老解压工具会显示乱码名）；不影响插件运行。

---

## 0. 结论摘要

| 层 | 现状 | 结论 |
|---|---|---|
| 制品元数据（manifest） | `i18n` 块 + 视图标题双语对象**已正确实现** | 只需修文案漂移 |
| 命令标题 / 设置项标题 | 单语中文 | 命令可在运行时按 locale 切换；**设置项无法双语**（宿主硬限制） |
| 面板 UI（插件自绘） | **完全未国际化**，约 84 条硬编码中文 | 主要工作量在这里 |

面板是实现重点：宿主规范明确要求「plugin-owned UI must localize itself」，而当前代码调用了 `app.getAppearance` 却只取 `base`，从未读取 `locale`。

---

## 1. 范围与明确不做的事

**做：**
- 面板内全部用户可见文案（标题、统计、分页、时间线、分组、检查器、空态、错误提示、aria-label、`<title>`）。
- `document.documentElement.lang` 随 locale 同步。
- 日期 / 数字格式化跟随应用 locale（不再只跟随操作系统）。
- 命令标题按 locale 注册。
- 面板在 locale 切换后即时重渲染（不要求用户重开标签页）。

**不做：**
- 不做第三种语言，不做语言包热更新或在线分发。
- 不翻译**会话数据本身**（消息内容、工具名、模型名、参数与返回值）——那是用户数据。
- 不翻译 `keywords`（`["trajectory","session","timeline","轨迹"]` 双语并存是优点，利于两种语言的搜索命中）。
- 不改动 `manifest.json` 已合规的 `i18n` 结构，不改包结构、权限、视图通道。
- 不引入 `renderer.extension`（高信任权限，与本任务无关）。

---

## 2. 宿主约束（实测，决定方案边界）

### 2.1 哪些 manifest 字段能写成 `{ "en": "...", "zh-CN": "..." }`

宿主校验函数 `localizedStringError(value, field)` 原文：
`must be a string or { en, "zh-CN" }`，且要求 **两个 locale 都必须存在且非空**。

| 字段 | 双语文对象 | 校验原文 |
|---|---|---|
| `manifest.i18n[locale].name / description / safetyNotes` | ✅ | `manifest.i18n must be an object of locale → { name?, description?, safetyNotes? }` |
| `contributes.views[].title` | ✅ | `view "<id>" requires a title` + `localizedStringError` |
| `ui.title` | ✅ | `manifest.ui.title` |
| composer transform `title` / `undoTitle` | ✅ | — |
| provider `category` / `description` | ✅ | — |
| session source `label` | ✅ | — |
| `contributes.commands[].title` | ❌ **必须 string** | `typeof command.title!="string" … requires a title` |
| `contributes.settings[].title` | ❌ **必须 string** | `typeof setting.title!="string" … requires a title` |

设置项渲染路径 `settingsView()` 把 `title` / `description` 原样透传给宿主设置界面，没有本地化环节。**结论：设置项文案只能单语，写成对象会被 `PluginCheck` 直接拒收。**

### 2.2 locale 从哪里取

| 运行位置 | 取法 | 来源证据 |
|---|---|---|
| 面板（视图） | `pluginBridge.invoke("app.getAppearance")` → `{ theme, base, locale, pluginTheme }`；并监听 `appearance:changed` | 运行时默认值 `{theme:"system",base:"system",locale:…,pluginTheme:null}` |
| 插件主进程 | `pi.app.getLocale()` 或 `pi.app.getAppearance()` | `buildApi()`：`app:{getVersion,getLocale,getAppearance,setTheme}` |

宿主自带模板（panel-basic）的写法，建议照抄：

```js
if (typeof appearance?.locale === "string" && appearance.locale) {
  document.documentElement.lang = appearance.locale;
}
```

官方 `pi.file-manager` 的 locale 归一化写法（同为宿主内置插件）：

```js
const pick = (a) => String(a?.locale ?? navigator.language ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
```

即：**凡是 `zh*` 一律映射到 `zh-CN`，其余一律 `en`**。这与本项目"只做两种语言"完全一致。

---

## 3. 现状盘点

### 3.1 规模

| 文件 | 含中文行数 / 总行数 | 说明 |
|---|---|---|
| `views/trajectory.js` | **78 / 922** | 全部 UI 文案硬编码 |
| `views/trajectory.html` | 6 / 278 | 静态文案 + `lang` 写死 |
| `main.js` | 4 / 512 | 命令标题 + 2 条 notes |
| `lib/jsonl.js` | 0 / 248 | 纯逻辑，无需处理 |

### 3.2 缺失的机制（根因）

1. `views/trajectory.js:82` `applyAppearance` **只读 `base`**，从未读 `locale`；`appearance:changed` 只用于换主题，不触发重渲染。
2. 无 `t()` / 词条表 / locale 状态，所有文案是字符串字面量。
3. `views/trajectory.html:2` `<html lang="zh-CN">` 写死 → 英文系统下无障碍朗读与拼写检查仍按中文。
4. `views/trajectory.js:135,141,152` 用 `toLocaleTimeString([], …)` / `toLocaleString()`，空数组表示"跟随系统"，**不跟随应用 locale**。

### 3.3 待译位置清单（约 84 条）

| 组 | 位置 | 条数 |
|---|---|---|
| 启动与桥错误兜底 | `js:14,17,25,26,44,48` | 6 |
| 加载中 / 空态 | `js:23,201,205,324,890`、`html:268,273` | 7 |
| 顶栏统计条 | `js:176,177,303,304,305,308,309,312,315,318,331,366` | 12 |
| 分页栏 | `js:395,400,401,403,404` | 5 |
| 标题与搜索框 | `html:7,253,261` | 3 |
| 时间线 / 并发说明 | `js:598,615,620` | 3 |
| 工具分组 | `js:465,501,505` | 3 |
| 检查器 · 记录字段 | `js:684,690,692,693,694,695,696` | 7 |
| 检查器 · 工具调用 | `js:701,703,704,705,709,712` | 6 |
| 检查器 · 用量 | `js:718,721,725,732,733,734,735,736,758,761,763,764,765,766,767,768,769` | 17 |
| 检查器 · 思考/错误/内容/Prompt | `js:743,746,749,750,754,782,784,786,787,788,794` | 11 |
| 主进程 | `main.js:35,214,217` | 3 |
| `lang` 属性 | `html:2` | 1 |

---

## 4. 设计方案

### 4.1 文件与加载

新增 `views/messages.js`（独立词条表，不依赖任何第三方库），在 `views/trajectory.html` 里**先于** `trajectory.js` 引入：

```html
<script src="messages.js"></script>
<script src="trajectory.js"></script>
```

`main.js` 侧另建 `lib/messages.js`（CommonJS），只放主进程用到的 3 条文案（命令标题 + 2 条 notes），避免为一句话把视图词条表拉进进程。

### 4.2 词条表结构

```js
// views/messages.js
globalThis.TrajectoryMessages = {
  "zh-CN": {
    "app.title": "会话轨迹",
    "header.messages": "{n} 条 · {turns} 个轮次",
    "pager.first": "首页",
    "pager.page": "第 {page} / {pages} 页 · 记录 {from}–{to}",
    "lane.tool": "工具",
    "group.tip": "{name} ×{count} · 累计 {total} · {start} → {end}（点击展开）",
    "inspector.record": "记录",
    "field.index": "序号",
    "usage.cacheRead": "缓存读",
    ...
  },
  "en": {
    "app.title": "Trajectory",
    "header.messages": "{n} messages · {turns} turns",
    "pager.first": "First",
    "pager.page": "Page {page} of {pages} · records {from}–{to}",
    "lane.tool": "tools",
    "group.tip": "{name} ×{count} · {total} total · {start} → {end} (click to expand)",
    "inspector.record": "Record",
    "field.index": "#",
    "usage.cacheRead": "cache read",
    ...
  },
};
```

约定：
- key 用 `域.语义` 点分小写，**不把中文原句当 key**（便于以后改文案）。
- 插值统一 `{name}` 形式，`t()` 用一次性替换，不做模板编译。
- 两个语言表 key 必须完全一致；缺 key 时回退到 `zh-CN`（不是回退到 key 本身，避免界面上出现 `pager.first`）。

### 4.3 `t()` 与英文复数

```js
let LOCALE = "zh-CN";

function t(key, vars) {
  const table = TrajectoryMessages[LOCALE] ?? TrajectoryMessages["zh-CN"];
  let text = table[key] ?? TrajectoryMessages["zh-CN"][key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}
```

中文没有单复数问题，英文有（`1 records` 是错的）。由于本项目只有 **两种** 语言，用最轻的办法解决：对需要复数的 key 提供 `_one` / `_other` 变体，由 `t()` 按 `vars.n` 选择。

```js
function tn(key, n, vars) {
  const suffix = n === 1 ? "_one" : "_other";
  const table = TrajectoryMessages[LOCALE] ?? TrajectoryMessages["zh-CN"];
  const picked = table[key + suffix] !== undefined ? key + suffix : key;
  return t(picked, { ...vars, n });
}
```

zh-CN 表里只需写基础 key（`header.messages`），en 表里写 `header.messages_one` / `header.messages_other`，`tn()` 找不到后缀自动落回基础 key。

**涉及复位的文案**：记录数、轮次数、工具调用次数、prompt 快照数、压缩次数、并发数、字符数、页码区间。

### 4.4 locale 解析与同步

```js
function pickLocale(appearance) {
  const raw = String(appearance?.locale ?? navigator.language ?? "").toLowerCase();
  return raw.startsWith("zh") ? "zh-CN" : "en";
}
```

`applyAppearance` 改成：

```js
const applyAppearance = (appearance) => {
  const base = appearance?.base;
  document.documentElement.dataset.base = (base === "light" || base === "dark") ? base : /* 原有推断 */;
  const next = pickLocale(appearance);
  document.documentElement.lang = next;
  if (next !== LOCALE) { LOCALE = next; renderAll(); }   // 关键：locale 变了要整体重渲染
};
```

### 4.5 重渲染策略

当前视图是命令式建 DOM，没有统一渲染入口。方案：

1. 抽出一个 `renderAll()`，把现在分散的 `applySnapshotMeta()` / `renderRows(true)` / `renderTimeline()` / `renderPager()` / 空态与状态文案统一收口；若重构成风险过高，退一步用 **缓存键** 方案：
2. 退路（改动最小）：把 `locale` 纳入现有的"是否需要重投影"判断键——`state.stamp` 旁加 `state.locale`，两者任一变化就 `location.reload()`。

> 建议先做 1。`location.reload()` 会丢失当前页、过滤词和展开的分组，属于可见退化；只有在第 1 步工作量失控时才用。

### 4.6 时间与数字格式化

`fmtTime` / `fmtDateTime` / `fmtNumber` 的 `toLocaleString([], …)` 改成显式传 locale：

```js
const tag = LOCALE === "zh-CN" ? "zh-CN" : "en-US";
date.toLocaleTimeString(tag, { hour12: false });
value.toLocaleString(tag);
```

注意：`fmtDuration`（`1m19s` / `2.3s`）是自造格式，两种语言通用，**不需要翻译**，保持原样以免破坏与 JSONL 实测数据的对照。

### 4.7 主进程侧

`main.js:35` 命令标题：

```js
const locale = await pi.app.getLocale().catch(() => "en");
const isZh = String(locale).toLowerCase().startsWith("zh");
await pi.commands.register({
  id: "trajectory.openView",
  title: isZh ? "Trajectory: 在右侧面板打开会话轨迹" : "Trajectory: Open session trajectory",
  ...
});
```

`main.js:214,217` 两条 notes 改为返回 **结构化标记** 而不是成品中文串（例如 `{ code: "truncated", max: 5000, kept: N }`），由面板侧用 `t()` 渲染。这样主进程不需要知道界面语言，也避免"主进程按启动时 locale 定型、切换语言后 notes 不跟着变"的死角。

**若不愿改投影层契约**，退路：主进程用 `pi.app.getLocale()` 选一次语言，接受"切换语言需重载插件才生效"。

### 4.8 manifest 侧

`manifest.i18n` 与 `views[].title` **保持现状**（已合规）。需要修的是文案漂移，两种语言都要改：

| 位置 | 现状 | 应改为 |
|---|---|---|
| `manifest.json:6`（zh 描述） | 含"会话选择器" | 删掉该词组 |
| `manifest.json:10`（en 描述） | 含 "session picker" | 删掉该词组 |
| `views/trajectory.js:23` | "正在请求会话列表…" | "正在读取当前会话…" / "Reading the current session…" |

`contributes.settings` 的 `title` / `description` 保持中文单语（宿主限制）。若确需双语，唯一妥协是写成中性表达，例如 `每页记录数 / Page size`——是否采用由你定，**默认不改**。

---

## 5. 词条对照表（节选，实施时补全到 ~84 条）

| key | zh-CN | en |
|---|---|---|
| `app.title` | 会话轨迹 | Trajectory |
| `filter.placeholder` | 过滤记录… | Filter records… |
| `empty.noSession` | 没有正在查看的会话。打开一个对话后这里会显示它的轨迹。 | No session in view. Open a conversation to see its trajectory. |
| `empty.noMessages` | 这个会话没有消息。 | This session has no messages. |
| `empty.pickRecord` | 选择一条记录查看详情。 | Select a record to inspect it. |
| `header.messages` | `{n}` 条记录 | `{n}` records |
| `header.tools` | `{n}` 次工具调用 | `{n}` tool calls |
| `header.turns` | `{n}` 个轮次 | `{n}` turns |
| `pager.page` | 第 `{page}` / `{pages}` 页 · 记录 `{from}–{to}` | Page `{page}` of `{pages}` · records `{from}–{to}` |
| `pager.first` / `prev` / `next` / `last` | 首页 / 上一页 / 下一页 / 末页 | First / Previous / Next / Last |
| `timeline.hint` | 时间跨度 `{span}`；工具轨道按真实起止绘制，点方块跳到对应记录。 | Span `{span}`; tool lanes use real start/end times — click a block to jump to its record. |
| `timeline.concurrency` | · 峰值 `{peak}` 个并发 | · peak `{peak}` concurrent |
| `group.tip` | `{name}` ×`{count}` · 累计 `{total}` · `{start}` → `{end}`（点击展开） | `{name}` ×`{count}` · `{total}` total · `{start}` → `{end}` (click to expand) |
| `field.type` | 类型 | Type |
| `field.duration` | 耗时 | Duration |
| `usage.cacheRead` | 缓存读 | cache read |
| `usage.cacheWrite` | 缓存写 | cache write |
| `usage.reasoning` | 推理 | reasoning |

> `KIND_LABEL`（`views/trajectory.js:32`）当前值全是英文（`user`/`model`/`tool`/`system`/`compact`），与中文标签"类型"拼出「类型: user」。改为词条：zh `用户 / 模型 / 工具 / 系统 / 压缩`，en `user / model / tool / system / compact`。

---

## 6. 实施步骤

### P0 — 修正缺陷（与 i18n 无关但同批做，成本极低）
1. `views/trajectory.html:2` 去掉写死 `lang`，改由 `applyAppearance` 设置。
2. 修 3 处文案漂移（第 4.8 节）。
3. `KIND_LABEL` 中英混排修正。

### P1 — 面板 UI 国际化（主体）
4. 新增 `views/messages.js`，先落 zh-CN 全量 ~84 条（照搬现有中文），en 同步补齐。
5. 新增 `t()` / `tn()` / `pickLocale()` / `renderAll()`，`applyAppearance` 接入 locale 与重渲染。
6. 逐块替换硬编码：错误兜底 → 空态/加载 → 顶栏统计 → 分页 → 时间线 → 分组 → 检查器 → Prompt 解剖。
7. 格式化函数传 locale（第 4.6 节）。

### P2 — 主进程与收尾
8. `main.js` 命令标题按 `pi.app.getLocale()` 分支。
9. `main.js:214,217` notes 改结构化标记，面板侧 `t()` 渲染（或采用退路方案）。
10. `README.md` 补一节「国际化」说明语言判定规则与新增词条的步骤。

---

## 7. 验证方案

| 检查 | 方法 | 通过标准 |
|---|---|---|
| 语法与运行时 | 用真实 `<script src>` + `onerror` 探针加载视图（**不要用 `new Function()`**，它发现不了顶层标识符与只读全局同名的 SyntaxError） | 无 `error`，`window.TrajectoryMessages` 就位 |
| 词条完整性 | 脚本比对两张表的 key 集合 | 差集为空；en 缺复数变体时回退正常 |
| zh 回归 | 现有 `group-regress` / `page-regress` / `conc-regress` / `live-regress` 等断言脚本，mock 桥返回 `locale:"zh-CN"` | 全绿，文案与改造前逐字一致 |
| en 渲染 | mock 桥返回 `locale:"en"`，快照关键节点文本 | 无中文字符残留（白名单：用户数据、工具名、模型名） |
| 语言切换 | 运行中派发 `appearance:changed` 且 `locale` 由 `zh-CN` 改 `en` | 文案即时切换；当前页、过滤词、展开的分组**不丢失** |
| `lang` 属性 | 同上场景读 `document.documentElement.lang` | `zh-CN` / `en` 跟随切换 |
| 宿主合规 | `PluginCheck` | 无 error（warning 逐条评估） |
| 打包 | `PluginPack` → `dist/local.pi-trajectory-0.1.0.piplug`（或升版本号） | 生成成功；条目数 = 源码文件数 + `views/messages.js` + `lib/messages.js` |
| 安装一致性 | 解包后与源码逐文件比对，同步到 `%USERPROFILE%\.pi-desktop\plugins\installed\local.pi-trajectory` | 逐字节一致 |
| 权限 | 不新增权限 | `permissions` 仍为 `ui.view, session.read.all, usage.read, fs.read` |

> 权限未变，**不需要**显式重载插件；仅热重载即可生效。

---

## 8. 风险与已知限制

1. **设置项文案无法双语**（宿主校验器强制 `string`）。这是唯一无法消除的限制，需在 README 中说明。
2. **命令标题只在注册时确定**。`pi.commands.register` 是 `onLoad` 里调用的，切换应用语言后需重载插件才会更新；若在意，可在 `appearance:changed` 时注销重注册（需确认宿主允许运行期改标题，实施前先验证）。
3. **`renderAll()` 重构有回归风险**：现有视图是命令式建 DOM，收口时容易漏掉 `state.renderedRange` / `state.expandedGroup` 等状态保持。建议先补一组"切换语言前后状态不变"的断言再动。
4. **不要翻译数据**：一旦把工具名或模型名也映射成中文，检查器就与 JSONL 原文对不上，破坏本插件"可与账本逐条对照"的核心价值。
5. **英文文案长度**普遍比中文长 30–50%，`narrow`（<900px）布局下的分页栏、统计条、分组 tooltip 需要复看重排，不能只换文字。

---

## 9. 验收标准

- [ ] 面板在 `locale` = `zh-CN` 与 `en` 下均无硬编码中文字面量残留（白名单除外）。
- [ ] 切换应用语言后界面即时更新，且页号 / 过滤词 / 展开分组不丢失。
- [ ] `document.documentElement.lang` 正确跟随。
- [ ] 时间与数字格式跟随应用 locale。
- [ ] 英文下无 `1 records` 一类单复数错误。
- [ ] `PluginCheck` 零 error；`PluginPack` 产物与安装目录逐字节一致。
- [ ] 权限列表未变；`manifest.i18n` 结构未变。

---

*文档范围：仅 zh-CN / en。如需第三种语言，第 4.3 节的 `_one`/`_other` 方案需升级为真正的复数规则表。*
