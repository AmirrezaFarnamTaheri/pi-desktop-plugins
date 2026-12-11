# 更新日志

本文件记录所有用户可见的改动，最新在前。版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.0] - 未发布

### 新增

- 设置项 `adaptiveRefresh`（默认关闭）：开启后按额度状态决定下一次刷新间隔，而不是所有账号都按同一个固定间隔轮询。
  - 已用尽（已用 ≥ 99.5%）的账号睡到该窗口重置时间再加 60 秒宽限；该窗口没有 `resetsAt` 或 `resetsAt` 已过期时退回基准间隔。
  - 接近用尽（已用 ≥ 85%），或 30 分钟内就要重置的账号，按 5 分钟（短间隔）轮询；两者同时成立时按「接近用尽」归因。
  - 其余账号按基准间隔轮询，基准就是上面那个「自动刷新间隔」设置，不会被悄悄改掉。
  - 非活跃账号再乘以 4 倍，最低 60 分钟。
  - 最终延迟带 ±10% 抖动（下限 30 秒），避免所有账号在同一秒一起刷新。
- 面板拿到的快照新增 `refreshPlan: { delayMs, reason }`，把这次选中的间隔与原因（`exhausted-until-reset`、`low-remaining`、`reset-soon`、`base`，非活跃账号再带 `+idle`）显式回传；关闭该设置时该字段为 `null`，原有固定节奏**完全不变**。
- 新增 `lib/refresh-policy.cjs`：纯函数模块，时钟与随机源由调用方注入，没有定时器、没有 I/O、没有新依赖，也不发任何请求。阈值、间隔、抖动比例、上限都能通过 `options` 覆盖。除 `nextDelayMs` 外还提供：
  - `backoffDelayMs`：失败后的重试间隔，`Retry-After` 优先（最低 5 秒），否则按 `baseMs · 2^min(failures, 6)` 指数退避，两者都以 6 小时封顶；
  - `isFresh`：超过 1 小时、时间戳跑到未来、或某个窗口在取数之后已经重置的额度判为过期；它就是快照缓存的准入条件——某个窗口在取数后已经重置时，60 秒缓存不再被直接复用，而是重新采集（`remainingPercent` 因没有任何调用方已移除）。
- 输入异常（没有 `windows`、`usedPercent` 不是数字、日期是 `NaN`、传入的是字符串）一律退回到文档里写明的兜底值，不会把 `NaN` 漏进延迟。
- 不新增权限或域名：这套策略只做算术。设置界面里也不新增输入项，只有上面那个开关。

### 修复

- 缺失的重置时间不再被发布成「立即重置」：相对秒数（`reset_in_seconds` / `resets_in_seconds` / `reset_after_seconds` 等）读不到时 `resetsAt` 是 `null`，不再取当前时间。此前卡片会显示 0 秒倒计时，并且该账号因为「重置时间已过去」永远不再被推荐。
- 没有用量值的窗口不再被发布成「已用 0% / 剩余 100%」：`used_percent` 为 `null`、或只有 `used` 没有 `limit` 时该窗口不进入快照，账号按「没有可识别的额度窗口」提示；`null` 与空字符串也不会再被 `Number()` 变成 0。
- 时长未知时 `windowMinutes` 是 `null`，不再是 `0`。
- 自定义来源的 `usedField` / `minutesField` / `resetField` / `usedCountField` / `limitField` 现在和 `path`、`remainingField` 一样支持点号路径（如 `quota.used_percent`）；此前这种写法会静默丢掉整个窗口。
- 映射窗口的 `key` 是「路径 + 该路径下的序号 + 结构化身份（每个选择器的角色与字段、`remainingScale`、`period`）」，在更靠前的 spec 里增删窗口不再重命名后面所有窗口，去重也只对真正相同的窗口生效。
- 同一字段被两个角色映射时不再塌成一个窗口：`usedField: "pct"` 与 `remainingField: "pct", remainingScale: 100` 此前共用一个 key，去重会丢掉其中一个，面板于是把 20% 的剩余显示成 80%。
- 重置时间的单位只看字段路径的**最后一段**：`quota_seconds.reset_at` 是绝对时间戳（此前被父级名字里的 `seconds` 误判为相对时长，重置时间被发布到几十年后），`quota.reset_in_seconds` 仍按相对秒数处理。
- 目标域名不在 `manifest.json` 的 `net.domains` 白名单内时，错误会明确指出是白名单问题（`DOMAIN_NOT_ALLOWED` 并给出域名），不再笼统报成网络故障。
- 手动窗口的 `period` 除 `session` / `day` / `week` / `month` / `credit` / `other` 外，还接受 `weekly` / `monthly`（以及 `7d`、`30d` 等）作为别名，不再落到 `other`；`manifest.json` 里的说明同步更正。
- `usedPercent` 与 `remainingPercent` 先四舍五入再取补数，两者之和不会超过 100%（此前 `0.05` 会变成 `0.1 + 100`）。
- 服务商提前吊销的令牌（尚未到期但接口返回 401/403）不再让每次轮询都重发同一个死令牌：插件账号会强制刷新一次并重试一次；若刷新本身返回 `AUTH_EXPIRED`，该账号停止重试，直到下次登录。此前 `credential()` 的强制刷新分支永远不会被调用。
- OAuth 令牌端点与额度请求共用同一套冷却账本与 `Retry-After`：此前 429 会以 0 ms 间隔重复请求、`retry-after: 120` 被完全忽略且不落盘。账本只保存请求摘要，不保存令牌。
- 2xx 但响应体不是预期 JSON（例如边缘节点返回的 HTML 页面）现在是 `INVALID_RESPONSE` 错误，不再被当成「该账号未返回任何额度窗口」的正常账号；OpenRouter 也不会再为这种响应断言「该密钥没有设置额度上限」。
- 白名单不再靠错误文本猜测：请求 host 与 `manifest.net.domains` 比对，已声明域名上的 `ENOTFOUND` / `EACCES` 等只能解释为网络故障，不会再被误报成 manifest 白名单问题。
- 只配置了 `remainingField` 的映射不再被同一对象里偶然出现的 `used_percent` 顶掉（Antigravity 同时返回两者时，10% 剩余此前会显示成 20% 已用）。
- 重置时间：全数字字符串按 epoch 解析（`"1893456000"` 此前被 `Date.parse` 丢掉，倒计时消失）；解析结果早于一天前则丢弃，`{reset_at: 600}` 不再是 1970-01-01。
- `num()` 只接受数字与数字字符串：`[]`、`true` 与对象不再被转换成 0/1；超过 1 MiB 的响应体在解析前拒绝（`RESPONSE_TOO_LARGE`），令牌端点同样如此。
- 冷却账本每个快照只同步读取一次，而不是每个请求读一次。
- Windows 上 `mode: 0600` 不生效：`safetyNotes` 与 `lib/auth-store.js` 的注释明确说明密钥与密文同目录、Windows 不强制该权限且未使用 DPAPI/safeStorage。

### 说明

- 调度思路移植自 `SwitchAI-Account-Manager` 的 `auto_refresh.rs`（该仓库以 MIT 许可发布，版权归其作者）：这里只按它的行为描述**重新实现**了调度算术，没有复制代码。该项目里客户端指纹伪装与国家/地区相关的代码一律没有移植，本模块也不需要它们。
- 关闭 `adaptiveRefresh`（默认）时，面板仍然按原来的固定间隔轮询，行为与 0.5.0 一致。

## [0.5.0] - 未发布

- 自定义来源支持 `method` 与 `body`：非 GET 请求把 body 作为 JSON 文本发出，并在缺省时补上 `content-type: application/json`；GET 携带 body 会直接报 `UNSUPPORTED`，而不是丢掉 body 后当成空响应。
- 新增 `remainingField` / `remainingScale`：接口给的是**剩余**比例时按 `(1 - 剩余 / scale) * 100` 换算成已用百分比，支持点号路径（如 `quotaInfo.remainingFraction`）；字段缺失时不会因为 `num(null) === 0` 被误算成 100% 已用。
- 网络白名单增加 `127.0.0.1`，用于把本机语言服务器的额度接口作为来源；该条目只有你自己配置的 sources 会用到。

### 把本机语言服务器当作额度来源

IDE 的语言服务器在 `127.0.0.1:<端口>` 上暴露 Connect 协议接口，例如
`/exa.language_server_pb.LanguageServerService/GetUserStatus`，需要 IDE 自己的 CSRF 令牌，
body 为 `{"wrapper_data":{}}`。这类接口不会返回 `used_percent`，所以要用
`remainingField` 而不是 `usedField`：

```json
[
  {
    "vendor": "antigravity",
    "label": "本地语言服务器",
    "url": "http://127.0.0.1:<端口>/exa.language_server_pb.LanguageServerService/GetUserStatus",
    "method": "POST",
    "headers": {
      "X-Codeium-Csrf-Token": "<IDE 的 CSRF 令牌>",
      "Connect-Protocol-Version": "1"
    },
    "body": { "wrapper_data": {} },
    "windows": [
      {
        "path": "<返回结构里额度列表的路径>",
        "remainingField": "<该元素下剩余比例的字段，可为点号路径>",
        "resetField": "<重置时间字段>",
        "period": "session"
      }
    ]
  }
]
```

- `path` / `remainingField` 是占位符：不同版本的语言服务器返回结构不同，请按 `GetUserStatus` 的实际响应对照填写；填错时卡片会显示「接口有响应，但没有识别到额度窗口」，不会伪造数字。
- 端口和令牌需要自己填：插件不扫描进程、不读取 IDE 的令牌文件，因此也不受 IDE 启动顺序影响。
- 该令牌等同于你的 IDE 会话，不要贴到公开位置或提交进仓库。

## [0.4.2] - 未发布

- 移除账号备注：账号名只显示检测到的身份，不再支持手填或改名（管理账号里的备注输入框一并移除）。
- 插件账号自动显示检测到的身份：ChatGPT 用 profile claim 的 name（昵称）作标题、email 显示为卡片 chip；Claude 用 /api/oauth/profile 的 account.email；GitHub Copilot 用额度接口返回的登录名。都拿不到时只显示厂商名，默认编号不再出现在卡片上。
- 登录时记录账号身份：ChatGPT 从 id_token 的 email claim、Claude 从令牌响应的 account.email_address 保存 email，刷新时沿用；取不到就不写该字段，旧凭据形状不变。
- 新增 Claude 邮箱查询（同源 GET /api/oauth/profile），失败只丢账号名、不影响额度读取。

## [0.4.1] - 2026-09-29

- 修复添加账号在首次失败、取消或网络异常后无法再次点击的问题。
- 取消额度页面标题栏吸顶，避免固定遮挡滚动内容。
- 支持直接在额度卡片编辑插件账号备注，保存即时反馈，失败可重试，刷新不丢草稿。

## [0.4.0] - 未发布

- ChatGPT / Claude / Copilot 支持同厂商多个独立账号（最多 10 个），添加不覆盖已有账号。
- 新增账号备注、单账号重新授权/删除、同厂商优先级上移/下移及持久化。
- 旧版单账号凭据自动迁移，刷新与删除按账号隔离。
- 每个插件账号独立展示额度，按优先级推荐同厂商中额度已知且未耗尽的账号；未知、失败和重置过期的数据不参与推荐。
- 推荐仅供用户在 Pi-Desktop 手动切换，不自动切换或转发对话请求。
- 手工令牌独立显示；CLI 自动发现仅在该厂商没有插件账号和手工令牌时回退。
- 不新增权限或域名；仍不访问宿主密钥库。

## [0.3.0] - 未发布

### 新增

- 面板「管理账号」：ChatGPT / Claude 浏览器 OAuth、GitHub Copilot 设备码授权，无需安装 CLI。
- 插件独立的加密凭据存储、ChatGPT / Claude 令牌过期前刷新、取消及退出。
- 本机回调失败时支持粘贴完整回调 URL；PKCE/state 校验、并发刷新合并和授权竞态保护。
- 无真实账号的授权、存储、回调及额度采集回归测试。

### 修复与兼容

- `autoDetect` 只控制 CLI 凭据回退；关闭后插件内授权及手工令牌仍生效。
- 服务商并行查询，减少面板超时；不向面板回传上游错误响应正文。
- 新增 `shell.openExternal` 权限及三个授权域名，升级后需重新加载并授权。
- 不修改 PI-Desktop，不读取宿主密钥库；仍需插件内单独授权一次。
- OpenRouter 仍使用 API Key；Kimi / Meta / Radius / xAI 仍使用自定义来源。

## [0.2.0] - 2026-09-29

### 新增

- **八家订阅服务商注册表**：厂商 id 与 PI-Desktop「用订阅登录」列表对齐 ——
  `anthropic`、`openai-codex`、`github-copilot`、`kimi-coding`、`meta`、
  `openrouter`、`radius`、`xai`。
- **GitHub Copilot 适配器**：读取编辑器留下的 `hosts.json` / `apps.json`，
  展示高级请求 / 聊天 / 补全三个每月额度快照。
- **OpenRouter 适配器**：按密钥的额度上限展示余额占比与已用金额。
- **通用适配器**：没有内置接口的服务商可在设置里配置 `sources`（URL + 字段映射），
  不写映射时按常见字段名自动识别窗口。
- **手工令牌**：设置项 `credentials` 可为任意厂商直接填令牌，填了即视为已登录。

### 变更

- **只显示已登录的账号**：拿不到凭据的服务商不再渲染出「未找到凭据」这类占位行。
- 进度条语义按用户反馈反过来：**绿色填充 = 剩余额度，灰色底槽 = 已用额度**；
  颜色阈值改为按剩余判定（>30% 绿、10–30% 橙、<10% 红）。
- 账号行的汇总 chip 从「最紧张 X%」（读数是已用，易误解）改为「剩余最少 X%」。
- 窗口模型新增 `credit` 档位（余额型额度），界面标签为「额度余额」。
- 头部改为实心背景 + 伪元素渐隐，修掉滚动时下方内容透出文字的瑕疵。

### 修复

- OpenAI 额度解析改用实测到的真实字段名（`limit_window_seconds`、
  `reset_after_seconds`、`reset_at`），修掉周期误判与重置倒计时缺失。
- 手动账号在 `minutes` 字段缺失时不再抛错。

## [0.1.0] - 2026-09-29

### 新增

- 首个版本：Anthropic、OpenAI 两家的 5 小时 / 每周额度可视化。
- 视图 + 面板共用一个 HTML，跟随应用深浅色与语言。
- 手动账号与演示数据。
