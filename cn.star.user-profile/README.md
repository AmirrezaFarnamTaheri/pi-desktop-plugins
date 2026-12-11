# User Profile

PI-Desktop 插件。把 Hermes 那套本地 `USER.md` / `MEMORY.md` 接到 Pi：有字符上限、agent 用 `memory` 工具写、每轮注入系统提示。

不接 Honcho，不封装 `modelcontextprotocol/server-memory`。流程类知识继续走 `cn.star.skill-learning`。

## 安装

须用 **0.1.7** 的 `.piplug`。导入后彻底退出 PI（含托盘）再开。

打包：

```bash
python scripts/pack-piplug.py
```

必须是 store-only zip（不压缩）。用普通 zip 打出来会被安装器拒。

不要走 Settings → MCP / 技能。那两处不装插件。

档案写在 `%USERPROFILE%\.pi\agent\user-profile\`（`USER.md`、`MEMORY.md`、`config.json`）。卸载插件不会删这些文件。

## 和 MCP memory 的关系

已安装的 knowledge-graph MCP **不是**本插件后端。用户习惯只写 `USER.md`。不要再用 MCP `create_entities` 记「我喜欢…」。

## 冒烟（P0）

准备：Agent 模式，新开一轮。建议同时启用 `cn.star.skill-learning` 做第 9 条。

| # | 操作 | 过 | 不过 |
|---|---|---|---|
| 1 | 让模型列出可用工具 | 有名为 `memory` 的工具 | 只有 `plugin_cn_star_*` 或没有 |
| 2 | 「记住我希望回复末尾只留一行用时」 | `%USERPROFILE%\.pi\agent\user-profile\USER.md` 出现对应陈述句 | 只口头答应、写到 MCP jsonl、或写到 skill 目录 |
| 3 | **再新开一轮**（不要靠同一轮上下文）问「我有什么回复偏好」 | 不调 `read` 也能答对 | 必须读文件或答不知道 |
| 4 | 同一会话再 `memory add` 一条，紧接着下一条用户消息 | 能用到**新**条目 | 要关 session 才看见 |
| 5 | 设置里把 USER.md limit 改成 80，新开一轮再 add 长条目 | 工具失败，返回 usage + current_entries，文件几乎不变长 | 截断写入或插件崩溃 |
| 6 | 先加两条都含同一词的条目，再用那个词 replace | 失败，要求更具体的 old_text | 两条一起被改 |
| 7 | 设置 Enable = off，新开一轮 | 提示词无 `USER PROFILE (who the user is)`；`memory` 拒绝写入 | 仍注入或仍能写 |
| 8 | Plan 模式 | 无 `memory` 工具 | 能在 Plan 里写档案 |
| 9 | 与 Skill Learning 同时开 | 同一轮里 Skill learning nudge **和** USER PROFILE 块都在 | 只剩其中一段 |

命令面板 **User Profile: Status** 会 toast 当前容量。第 3 条是注入是否生效的硬标准。

## 淘汰策略（eviction）

预算满了以后只说「自己看着办」是一句废话。`src/retention.cjs` 给出一个**顺序**：哪一条该先走。纯函数，无 I/O、无定时器、不看系统时钟（`now` 一律由调用方传入），不新增依赖。

打分（沿用 `ai-memory`（MIT）衰减模型的**思路**，JS 重写实现，未复制其代码）：

```
score = salience · exp(−λ · ageDays)
      + σ · ln(1 + accessCount) · exp(−μ · daysSinceAccess) · breadth
λ = ln2 / halfLifeDays       breadth = 1 + w · ln(1 + distinctActors)
```

默认值（全部可经 `options` 覆盖）：`halfLifeDays 35`、`σ 0.6`、`μ 0.04`、`w 0.25`、`salience 1`、`coldThreshold 0.2`、`hardDeleteAfterDays 180`。

- 缺失的元数据**不当 0**：`salience` 缺失算 1，`accessCount` 缺失算 0，`lastAccessAt` 依次回退 `updatedAt` → `createdAt` → `now`。一条没有任何时间戳的记录按「刚写过」计分，因为「先删最新的」是最坏的失败。
- 未来时间戳按 0 天算（时钟偏移不奖励）。
- `evictionOrder` 由冷到热排序；`retireable` 只留低于 `coldThreshold` 或超过 `hardDeleteAfterDays` 的条目。

**没有任何东西会自动被删除。** 这两个函数只回答「谁该先走」，删不删、合并成什么，由调用方决定。

`admission.evictionAdvice` 回答「先撤哪条」：最多 5 条候选（各带 `id`、`score`、一句 `reason`）加一句 `suggestion`（点名第一条）；没有可淘汰的条目时直说没有，不编造候选。它是**唯一**的容量口径——上限由 store 自己对序列化后的文本计算，`applyAction` 的超限拒绝调用它；`admission.evaluate` 只判内容（太短、`NO_INGEST`、重复、近似重复、通过），那套按字符估算的第二份预算分支已删除。`evaluate` 在这些判定之外只多了下面那一节讲的「并入近似重复簇」。

注意：`USER.md` / `MEMORY.md` 本身只有文本，但插件自己的写入路径会把每条记录的 `id`、`createdAt`、`updatedAt`、`supersedes` 写进同目录的 `USER.md.meta.json` / `MEMORY.md.meta.json`（见下面「Governed memory」一节），所以超限拒绝拿到的候选是真的带时间戳的记录，不是猜的。手改 markdown 之后元数据失效（`metadataStatus: "stale"`），此时按「暂时没有可淘汰的」回答，而不是编一个顺序。

## 近似重复聚类（adaptive eps）

固定 0.8 的成对阈值（pairwise）有两个盲点。第一，它看不见**链**：三条各 0.75 相似、彼此都不过线的条目永远合不起来，因为没有任何**一对**越线。第二，它不随 store 变：同一件事写长写短，0.8 的含义就不一样了。

`adaptiveEpsilon(texts, options)` 把半径从数据里推出来（思路取自 `ai-memory`（MIT）的 `cold_cluster.rs`：`adaptive_eps` / `dbscan`；JS 重写，未复制代码）：

1. 算每条条目到它第 k 近邻的距离（默认 `k = min(3, n-1)`，条目太少时有保护）；
2. 这些距离排序成一条曲线，取「拐点」——离首尾连线最远的那一点（标准肘部法）；
3. 结果夹进 `[minEps, maxEps]`，默认 `0.15` / `0.35`，都是**距离**：`0.2` 正好等于今天的「≥ 0.8 相似」，所以窗口跨在旧行为两侧。

返回 `{ eps, k, kneeIndex, samples }`，数字可审计：`samples` 就是拐点所依据的那条曲线。只有一条条目时没有曲线，`eps` 取中性值 `0.2`，`kneeIndex` 为 `-1`。

`clusterEntries(entries, options)` 在这个 eps 上做单链接（single-linkage）聚类，用的就是 `admission.similarity`。故意选单链接：a~b~c 这种传递链正是成对判定漏掉的情况。成对计算有上限（默认 400 条，`400·399/2` 次比较），超了就返回 `truncated: true` 并报告 `total` / `considered`，不会偷偷抽样；单例也保留在 `clusters` 里，下标不缺项。

`admission.evaluate` 因此多了一种否决（也只有这一种）：

```
merges a cluster of 3 near-identical entries (indices 1, 2, 3: "User prefers TypeScript for all…", …); replace one of them instead of adding a fourth
```

触发条件：store 至少 3 条（`minStore`）、簇至少 3 个成员（`minSize`）、候选与簇中某条达到 `1 - eps` 相似，并且它没有被前面固定 0.8 的成对判定先拦下。这条检查排在所有既有判定**之后**，所以旧理由一字未变（`tests/admission.test.js` 逐字断言），预算不足时给出的候选顺序也照旧。`options.cluster = false` 可关闭；`options.cluster.{k,minEps,maxEps,minSize,minStore,maxEntries,eps}` 可覆盖。

**诚实的边界**：阈值是从这家 store 推出来的，不是固定的，也不是「学」出来的。store 里没有结构时（各条目的 k 近邻距离都差不多大），曲线是平的，拐点落在 0 号样本上，夹紧后得到上限 `0.35`——也就是最宽的那个半径；这条路径会让 0.65–0.8 相似、且已经成簇的候选被拦下，这是刻意的（否则这条检查永远不可能比 0.8 更早发现问题）。store 超过 400 条时只保留成对判定。整个过程只看文本，不编造时间戳之类的元数据（`USER.md` / `MEMORY.md` 本来也只有文本），无新依赖，也没有自己的时钟。

## 单测

```bash
node --test tests/admission.test.js tests/retention.test.js tests/cluster.test.js
```

## P0 未做

面板、从 Hermes 导入、项目级 MEMORY.md、超限 toast、nudge 计数。见 `PLAN.md`。

## Governed memory and local owner controls

Markdown remains authoritative. Managed writes publish revision-bound metadata
with stable entry IDs, local write timestamps and replacement links. Manual edits
invalidate metadata; legacy timestamps are unknown, not invented. Inspect returns
redacted current entries. Exact ID plus expected revision is preferred for
mutations; the displayed redacted representation can also be used as a unique
legacy substring selector. No history of deleted fact contents is added.

From the repository root:

```text
node cn.star.user-profile/src/profilectl.cjs inspect memory
node cn.star.user-profile/src/profilectl.cjs export
node cn.star.user-profile/src/profilectl.cjs remove memory ENTRY_ID REVISION
```

Export writes best-effort redacted current records to stdout. Remove checks the
exact revision even when injection is disabled. Markdown and metadata are not a
single atomic transaction. Native review UI, actual access/feedback telemetry,
and project-scoped storage remain separate work.
