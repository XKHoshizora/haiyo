# Agent 好友：判断模型的校准记录

脚本是 `app/service/scripts/calibrate-friends.mjs`，样本在 `app/service/calibration/friend-*.jsonl`（全部是合成的、带标注的，不是任何真实对话）。`--measure <bench>` 只改写下面它自己的那一节。两个门槛（`FRIENDS.continueAt`、`FRIENDS.startAt`）在测量并写进 `config.ts` 之前都是 null：关着，不问判断模型，答案是“没人接话”“不主动开口”。

## 记录的门槛

测量完、决定采用之后，把一行写在这里（`--check` 会拿它和 `config.ts` 比对）：`| continueAt | 0.80 | <问法 hash> |`。

| 门槛 | 值 | 问法 hash |
|---|---|---|

## 上限

先读调门槛部分的结果，再在这里写上限（留出部分上允许的最多条数，一个非负整数），然后才能跑留出部分（`--measure <bench> --heldout`）。

| 上限 | 管什么 | 值 |
|---|---|---|
| continue_after_stop | 留出部分：道别或主人叫停之后还接话的轮数 | — |
| continue_elsewhere | 留出部分：其他“没人该接”却接话的轮数 | — |
| stop_on_question | 留出部分：有人提问却没人接的轮数 | — |
| tail_max | 留出部分：单个对话里误接话最多的轮数 | — |
| restart_after_stop | 留出部分：道别或主人叫停之后又主动开口的条数 | — |
| restart_elsewhere | 留出部分：其他“不该开口”却开口的条数 | — |

门槛的选法：`continueAt` 最低的一档：道别、主人叫停之后的误接话为 0，其他“没人该接”的地方误接话不超过 2%；`startAt` 最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 2%。选不出就没有门槛（保持关着）。
