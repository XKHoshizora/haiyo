# 记忆的实际开销（T0.0 基线）

设计：[docs/design/2026-12-08-knows-you-better.md](../../design/2026-12-08-knows-you-better.md) 第 0 片 T0.0。

## 怎么量

在验收站的服务目录里，只读地跑一次（只读 `DATABASE_URL`；每条语句都在只读事务里；只打印条数和点数，不读也不打印任何笔记、消息、名字或 id）：

```
DATABASE_URL=postgres://... node scripts/memory-spend.mjs --days 30 --points 20
```

`--points` 填站点的 `MEMORY.freeDailyPoints`（没改过就是 20）。

## 结果

**还没有在验收站上量过。** 下表等操作者跑完上面的命令后填。

| 项 | 数 |
|---|---|
| 有开销的人日（几位主人） | |
| 每人每天用掉的点数：中位 / 95 分位 / 最大 | |
| 顶到上限的人日（用掉 ≥ 20 减去一次调用的 95 分位） | |
| 95 分位那天还剩几点 | |
| 一次记忆调用（不分种类）：中位 / 95 分位 / 最大 | |
| 同期计数：`review_run` / `hearsay_call` / `summary_run` / `memory_refused_allowance` | |

## 怎么读

- 95 分位加第 0 片估的增量（每次小憩约 0.1 点，每位 Agent 每周一次小结约 1 点）超过 16 点，就先调 `MEMORY.freeDailyPoints`，事后在这里写明调成了多少、为什么。
- `memory_refused_allowance` 不为零，说明已经有人当天后面的不再学了。
- **量不出来的一项**：设计要「一次小憩、一次入梦各几点」。记忆调用的运行记录（`agent_runs`，`purpose = 'memory'`）不记这次调用是小憩、入梦、听说还是滚动摘要，所以脚本只能给出「一次记忆调用」的分布，再配上同期各类调用的次数。要分开量，得先让运行记录带上种类（不在第 0 片里）。
