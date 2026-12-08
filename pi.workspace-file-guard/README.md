# C盘防垃圾

防止模型把测试、日志、缓存、临时文件写到系统盘、桌面、下载。垃圾只待在当前项目的 `Temp` 或 scratch。

启用一次即可。路径按当前机器解析，不写死盘符或用户名。这是行为约束，不是磁盘锁。

## 提供什么

- Skill：`skills/workspace-file-guard.md`（插件启用期间注入 Agent）
- 工具：`project_root` / `check_path` / `temp_env` / `tmp_layout`
- 拒绝清单：`references/denied-paths.md`
- 分类器：`guard.js`

## 文件该写到哪

| 类型 | 位置 |
| --- | --- |
| 用户要求保留的源码 | 工作区（`src/`、`tests/` 等） |
| 一次性草稿、转储、日志 | `$PI_SCRATCH_DIR` |
| 项目本地缓存 / 一次性测试 | `$project/Temp/` |

禁止：桌面、下载、文档、系统临时目录；项目在其他盘时禁止写到系统盘；Program Files、`/usr`、`/Applications`。

## 权限

| 权限 | 用途 |
| --- | --- |
| `agent.prompt.inject` | 注入护栏规则，让 Agent 默认把垃圾文件关在工作区 / scratch |
| `agent.tool.register` | 注册路径分类工具，供 Agent 在写文件前查询 |

不申请 `fs.*` 宿主文件系统权限、网络、剪贴板或后台服务权限。为识别 Linux/XDG 自定义用户目录，分类器会只读本机 `~/.config/user-dirs.dirs`（若存在），不会上传或返回该文件原文。插件本身不写盘、不改 ACL、不联网；真正落盘的仍是 Agent 自己的 Write / Bash。

## 安装

1. PI-Desktop → 扩展 → 安装插件包，选择 `packages/pi.workspace-file-guard-0.2.7.piplug`。
2. 若出现权限确认，勾选 `agent.prompt.inject` 与 `agent.tool.register`（当前宿主对本地 `.piplug` 可能按清单静默全授）。
3. 新开一个 Agent 会话，skill 才会注入。

也可把本目录当作开发插件加载（保存后热重载）。开发插件扩权后请重新「加载开发插件」，不要只点「重新加载」。

## 开发验证

```bash
node tests/workspace-file-guard-guard.test.js
node tests/workspace-file-guard-main.test.js
python scripts/pack_plugin.py plugins/pi.workspace-file-guard
python scripts/rebuild_catalog.py
python scripts/security_audit.py --check-packages
```

## 能力边界

- 不是事后清理磁盘。
- 不是跨项目访问隔离。
- 不是操作系统沙箱、BitLocker、SIP 或文件夹 ACL。
- `root` 覆盖只在用户明确选择项目根时使用；工具无法验证该选择，不能把它当成安全边界。
- `explicit` 只是模型对用户意图的声明；桌面、下载、文档和系统临时目录即使标记也禁止。

## 能力 / 数据流

| 能力 | 数据 | 方向 |
| --- | --- | --- |
| `agent.prompt.inject` | 本插件 `skills/workspace-file-guard.md` 规则文本 | 注入当前会话的系统提示，不读聊天记录 |
| `agent.tool.register` | 调用参数里的路径字符串；`pi.workspace.get()` 的工作区路径；`PI_SCRATCH_DIR` / 主目录 / 常见系统目录 | 只返回分类结果与环境变量建议，不写盘 |
| 文件系统 | 本机 `~/.config/user-dirs.dirs`（若存在） | 仅用于识别 XDG 用户目录，不上传、不返回原文 |
| 网络 / 剪贴板 / 后台服务 | 无 | 不申请、不使用 |

失败路径：没有打开工作区且未传 `root` 时工具返回 `ok: false`，不会回退到插件安装目录或 cwd。桌面、下载、文档、系统临时目录即使 `explicit=true` 也拒绝。

## Command permission policy

`lib/command-guard.cjs` classifies a shell line; `lib/permission-policy.cjs` turns that
classification into a decision, because a classifier nobody consults stops nothing.

Three modes, defaulting to the one that cannot break a session:

| Mode | Blocks |
|---|---|
| `observe` (default) | nothing — returns the decision and the reasons |
| `deny` | a denied leaf (interpreter, remote fetch, deletion, persistence) and any read of a credential store |
| `strict` | `deny`, plus anything the classifier could only answer `ask` |

The credential tier (`~/.ssh`, `~/.aws/credentials`, `.npmrc`, `.pgpass`,
`.git-credentials`, `.kube/config`, `.docker/config.json`, `state.vscdb`,
`google_accounts.json`, `oauth_creds.json`) exists because verbs cannot see intent:
`cat` is read-only right up until the file is an RSA key. `allowCredentialRead: true`
is the explicit opt-in, so a legitimate key read is a decision, not an accident.

Every decision also carries an ordered **stage trace** — `classify`, `credential`,
`mode`, then `decision` — capped at twelve stages with a `traceTruncated` flag, and
`assess_command` returns it. A verdict alone cannot be audited: when the guard
allows something surprising, the useful question is which stage allowed it and
which stages never ran. `decide()` is pure, so the same command line replays the
same trace. (The shape is taken from prodex's `route_decision` — the ordering and
the explicit truncation accounting are the value; the code is ours, since prodex
is a Rust and Mojo proxy behind a resident daemon.)

**Not yet wired to enforcement.** `decide()` returns `{ block, reason }` in the shape a
`tool_call` hook expects, but this plugin declares no `agentExtensions` entry today, so
nothing calls it automatically — `assess_command` remains advisory. Wiring it means one
`.mjs` under `extensions/` (the host loads `contributes.agentExtensions: ["extensions/x.mjs"]`,
as `pi.thinkrail` does) calling `pi.on("tool_call", …)` and returning the decision. That
was left undone on purpose: an interceptor that misfires in front of every tool call is
worse than none, and its runtime contract should be confirmed against a live host first.

## Two-call confirmation gate

`lib/confirm.cjs` is the confirmation for actions that cannot be undone.
`clear: true` on fast-browser's `storage_import` is its first caller: that option
empties the page's storage before writing, and a tool call has nowhere inside it to
ask "are you sure" — so the protocol asks the model to say the same thing twice
instead.

| Request | Result |
|---|---|
| first sighting of a key | `{ state: "pending", key, expiresAt }` — nothing is performed |
| the same key again inside the window | `{ state: "confirmed", key, expiresAt: null }` — the caller performs the action |
| the same key after the window | pending again, because an expired entry is dropped rather than reused |

`canonicalKey(action)` sorts object keys at every depth, so a request built in
another key order still counts as identical, while `5`, `"5"` and `[5]` stay
distinct. A canonical text longer than 512 characters is hashed rather than
truncated: truncation made correctness depend on where the difference fell, so two
states agreeing over the first 512 characters shared a key and the second one
confirmed an action nobody had seen. Below the depth limit the same reasoning
applies — a subtree that deep is digested, not replaced by a marker, so two
payloads differing only at depth 14 stay distinct. The only values that share a
marker are those JSON itself cannot render: a cycle, a `BigInt`, a throwing getter.

`createGate({ maxEntries = 32, ttlMs = 120000, now = Date.now })` returns
`{ request, reset, size }`. Expired entries are deleted on the way past, so `size()`
cannot grow forever, and overflow evicts the oldest *insertion* — FIFO, not LRU:
the key that keeps arriving is the one being repeated, so refreshing its position
would keep an armed action alive while the ones nobody confirms fall out. The
module is pure on purpose — no timers, no I/O, no persistence — because an armed
destructive action surviving a reload is the failure mode nobody wants.

`tests/confirm.test.js` covers the gate. `io.github.ldzhouquan.fast-browser/lib/confirm.cjs`
is a byte-identical copy, since plugins install independently and cannot require
across plugin directories; `scripts/audit-plugins.cjs` declares the pair, so
`npm test` fails if the two drift.
