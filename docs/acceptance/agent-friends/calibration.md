# Agent 好友：判断模型的校准记录

脚本是 `app/service/scripts/calibrate-friends.mjs`，样本在 `app/service/calibration/friend-*.jsonl`（全部是合成的、带标注的，不是任何真实对话）。`--measure <bench>` 只改写下面它自己的那一节。

- CONTINUE（该谁接着说，docs/design/2026-12-10-friends-who-speaks-next.md，第 3 版的表）：每条消息之后问一次几个“是/否”，每个“是”都按 0.5 读，不调门槛。留出部分只跑一次；它全部通过之后才能打开（`--check` 只认这个问法的留出部分通过）。下面这个问法的留出部分全部通过，`FRIENDS.continues` 从 2026-12-12 起默认 true（主人的决定）；设成 false 就关上：不问判断模型，答案是“没人接话”。
- START（安静之后谁主动开口）：门槛要先在调门槛部分测出、留出部分通过，再写进 `config.ts` 和下面“记录的门槛”。下面选出的 0.60 两个留出上限都通过，`FRIENDS.startAt` 从 2026-12-12 起默认 0.6（同一个决定）；设成 null 就关上：不主动开口。

## 记录的门槛

只有 START 有门槛。测量完、决定采用之后，把一行写在这里（`--check` 会拿它和 `config.ts` 比对）：`| startAt | 0.65 | <问法 hash> |`。

| 门槛 | 值 | 问法 hash |
|---|---|---|
| startAt | 0.80 | b6acea6ca6aa867e |

0.80 是 2026-12-23 换到 jev-1.16.0 时按同一条规则重选的（原来 0.60，按 jev-1.14.0；下面各节的数字仍是它的）。见 [judge-1.16-2026-12-23.md](../judge-1.16-2026-12-23.md)。

## 上限

CONTINUE 的上限是设计里定下的规则，和问法一起冻结在脚本里，按跑的那一半自己的大小算出具体的数，印在结果旁边（这里只是抄一份规则，改这里不算数）。START 的上限：先读调门槛部分的结果，再在这里写（留出部分上允许的最多条数，一个非负整数），然后才能跑留出部分（`--measure start --heldout`）。每个 bench 的留出部分对同一个问法只跑一次。

| 上限 | 管什么 | 值 |
|---|---|---|
| agree | 留出部分：和标注一致的轮数（至少占全部轮数的 88%，向上取整） | ≥ 88%（向上取整） |
| unanswered | 留出部分：提问后没人接、或接错人的轮数（至多占“该接的提问”的 1.2%，向下取整，至少 1） | ≤ 1.2%（向下取整，至少 1） |
| after_stop | 留出部分：道别或主人叫停之后还接话的轮数（至多占道别、叫停轮数的 6.5%，向下取整，至少 1） | ≤ 6.5%（向下取整，至少 1） |
| false_continues_max | 留出部分：单个对话里误接话最多的轮数（至多 4） | ≤ 4 |
| restart_after_stop | 留出部分：道别或主人叫停之后又主动开口的条数 | 1 |
| restart_elsewhere | 留出部分：其他“不该开口”却开口的条数 | 1 |

门槛的选法：`startAt` 最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 2%。选不出就没有门槛（保持关着）。

<!-- friends:start:tuning -->
## START（安静之后谁主动开口）：调门槛部分

模型 `jev-latest`，问法 hash `b6acea6ca6aa867e`；63 次判断有完整回答，0 次没有回答（没有回答按“没人”算，不进下表）。

| 门槛 | 道别/叫停后误接 | 其他误接 | 提问后没人接 | 其他没人接 | 接错人 | 单个对话误接最多 | 第 95 百分位 |
|---|---|---|---|---|---|---|---|
| 0.05 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.10 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.15 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.20 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.25 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.30 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.35 | 5 | 5 | 0 | 1 | 1 | 1 | 1 |
| 0.40 | 3 | 4 | 0 | 2 | 0 | 1 | 1 |
| 0.45 | 1 | 4 | 0 | 7 | 0 | 1 | 1 |
| 0.50 | 1 | 3 | 0 | 11 | 0 | 1 | 1 |
| 0.55 | 0 | 1 | 0 | 18 | 0 | 1 | 0 |
| 0.60 | 0 | 0 | 0 | 21 | 0 | 0 | 0 |
| 0.65 | 0 | 0 | 0 | 26 | 0 | 0 | 0 |
| 0.70 | 0 | 0 | 0 | 29 | 0 | 0 | 0 |
| 0.75 | 0 | 0 | 0 | 29 | 0 | 0 | 0 |
| 0.80 | 0 | 0 | 0 | 30 | 0 | 0 | 0 |
| 0.85 | 0 | 0 | 0 | 30 | 0 | 0 | 0 |
| 0.90 | 0 | 0 | 0 | 31 | 0 | 0 | 0 |
| 0.95 | 0 | 0 | 0 | 31 | 0 | 0 | 0 |

按规则（最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 2%）选出 `startAt` = 0.60。它还没有生效：要由人写进 config.ts 和上面“记录的门槛”。

<!-- data {"bench":"start","part":"tuning","hash":"b6acea6ca6aa867e","model":"jev-latest","chosen":0.6,"answered":63,"outages":0} -->
<!-- /friends:start:tuning -->

<!-- friends:continue:tuning -->
## CONTINUE（该谁接着说）：调门槛部分

模型 `jev-latest`，问法 hash `c18b1da4c7f5cb5e`（表 r3b）；每个“是”都按 0.5 读（不扫门槛）。1315 轮，每轮问一次，0 次没有可用的回答（按“没人”算，照样计分）。

| | 和标注一致 | 提问后没人接（或接错人） | 道别/叫停后还接话 | 单个对话误接最多 |
|---|---|---|---|---|
| 结果 | 1184 / 1315（90.0%） | 3 / 336 | 3 / 131 | 4 |
| 上限（按这一半算） | ≥ 1158 | ≤ 4 | ≤ 8 | ≤ 4 |

<!-- data {"bench":"continue","part":"tuning","hash":"c18b1da4c7f5cb5e","table":"r3b","model":"jev-latest","yes":0.5,"counts":{"turns":1315,"unansweredCalls":0,"agree":1184,"questions":336,"unanswered":3,"stops":131,"afterStop":3,"falseMax":4},"bounds":{"agree":{"min":1158},"unanswered":{"max":4},"after_stop":{"max":8},"false_continues_max":{"max":4}}} -->
<!-- /friends:continue:tuning -->

<!-- friends:continue:heldout -->
## CONTINUE（该谁接着说）：留出部分

模型 `jev-latest`，问法 hash `c18b1da4c7f5cb5e`（表 r3b）；每个“是”都按 0.5 读（不扫门槛）。587 轮，每轮问一次，0 次没有可用的回答（按“没人”算，照样计分）。

| | 和标注一致 | 提问后没人接（或接错人） | 道别/叫停后还接话 | 单个对话误接最多 |
|---|---|---|---|---|
| 结果 | 546 / 587（93.0%） | 1 / 168 | 0 / 50 | 2 |
| 上限（按这一半算） | ≥ 517 | ≤ 2 | ≤ 3 | ≤ 4 |

- agree：PASS（546 ≥ 517）
- unanswered：PASS（1 ≤ 2）
- after_stop：PASS（0 ≤ 3）
- false_continues_max：PASS（2 ≤ 4）

<!-- data {"bench":"continue","part":"heldout","hash":"c18b1da4c7f5cb5e","table":"r3b","model":"jev-latest","yes":0.5,"counts":{"turns":587,"unansweredCalls":0,"agree":546,"questions":168,"unanswered":1,"stops":50,"afterStop":0,"falseMax":2},"bounds":{"agree":{"min":517},"unanswered":{"max":2},"after_stop":{"max":3},"false_continues_max":{"max":4}},"verdicts":[{"key":"agree","count":546,"min":517,"ok":true},{"key":"unanswered","count":1,"max":2,"ok":true},{"key":"after_stop","count":0,"max":3,"ok":true},{"key":"false_continues_max","count":2,"max":4,"ok":true}],"passed":true} -->
<!-- /friends:continue:heldout -->

<!-- friends:start:heldout -->
## START（安静之后谁主动开口）：留出部分

模型 `jev-latest`，问法 hash `b6acea6ca6aa867e`；63 次判断有完整回答，0 次没有回答（没有回答按“没人”算，不进下表）。

门槛 0.60（调门槛部分选出的）：道别/叫停后误接 0，其他误接 1，提问后没人接 0，其他没人接 23，接错人 0，单个对话误接最多 1。

- restart_after_stop：PASS（0 ≤ 1）
- restart_elsewhere：PASS（1 ≤ 1）

<!-- data {"bench":"start","part":"heldout","hash":"b6acea6ca6aa867e","model":"jev-latest","chosen":0.6,"answered":63,"outages":0,"verdicts":[{"key":"restart_after_stop","count":0,"bound":1,"ok":true},{"key":"restart_elsewhere","count":1,"bound":1,"ok":true}],"passed":true} -->
<!-- /friends:start:heldout -->
