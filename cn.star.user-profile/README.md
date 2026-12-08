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

`admission.evaluate` 只在「超预算」这一种结果上附加 `candidates`（最多 5 条，各带 `id`、`score`、一句 `reason`）和 `suggestion`（点名第一条）；没有可淘汰的条目时直接说没有，不编造候选。其它判定（太短、`NO_INGEST`、重复、近似重复、通过）一字未变。

注意：`USER.md` / `MEMORY.md` 目前不存**每条**的时间戳，所以插件自己的写入路径传的仍是纯字符串——此时诚实的答案是「暂时没有可淘汰的」。保留元数据的调用方（条目传 `{ id, text, createdAt, accessCount, … }`，或把 `options.now` 固定成某个时间）才能拿到有意义的顺序。

## 单测

```bash
node --test tests/admission.test.js tests/retention.test.js
```

## P0 未做

面板、从 Hermes 导入、项目级 MEMORY.md、超限 toast、nudge 计数。见 `PLAN.md`。
