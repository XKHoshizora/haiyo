# Agent 好友：判断模型的校准记录

脚本是 `app/service/scripts/calibrate-friends.mjs`，样本在 `app/service/calibration/friend-*.jsonl`（全部是合成的、带标注的，不是任何真实对话）。`--measure <bench>` 只改写下面它自己的那一节。

- CONTINUE（该谁接着说，docs/design/2026-12-10-friends-who-speaks-next.md，第 3 版的表）：每条消息之后问一次几个“是/否”，每个“是”都按 0.5 读，不调门槛。`FRIENDS.continues` 默认 false：关着，不问判断模型，答案是“没人接话”。留出部分只跑一次；它全部通过之后才能打开（`--check` 只认这个问法的留出部分通过）。
- START（安静之后谁主动开口）：`FRIENDS.startAt` 在测量并写进 `config.ts` 之前是 null：关着，答案是“不主动开口”。

## 记录的门槛

只有 START 有门槛。测量完、决定采用之后，把一行写在这里（`--check` 会拿它和 `config.ts` 比对）：`| startAt | 0.65 | <问法 hash> |`。

| 门槛 | 值 | 问法 hash |
|---|---|---|

## 上限

CONTINUE 的上限是设计里定下的规则，和问法一起冻结在脚本里，按跑的那一半自己的大小算出具体的数，印在结果旁边（这里只是抄一份规则，改这里不算数）。START 的上限：先读调门槛部分的结果，再在这里写（留出部分上允许的最多条数，一个非负整数），然后才能跑留出部分（`--measure start --heldout`）。每个 bench 的留出部分对同一个问法只跑一次。

| 上限 | 管什么 | 值 |
|---|---|---|
| agree | 留出部分：和标注一致的轮数（至少占全部轮数的 88%，向上取整） | ≥ 88%（向上取整） |
| unanswered | 留出部分：提问后没人接、或接错人的轮数（至多占“该接的提问”的 1.2%，向下取整，至少 1） | ≤ 1.2%（向下取整，至少 1） |
| after_stop | 留出部分：道别或主人叫停之后还接话的轮数（至多占道别、叫停轮数的 6.5%，向下取整，至少 1） | ≤ 6.5%（向下取整，至少 1） |
| false_continues_max | 留出部分：单个对话里误接话最多的轮数（至多 4） | ≤ 4 |
| restart_after_stop | 留出部分：道别或主人叫停之后又主动开口的条数 | — |
| restart_elsewhere | 留出部分：其他“不该开口”却开口的条数 | — |

门槛的选法：`startAt` 最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 2%。选不出就没有门槛（保持关着）。

<!-- friends:start:tuning -->
## START（安静之后谁主动开口）：调门槛部分

模型 `jev-latest`，问法 hash `b6acea6ca6aa867e`；63 次判断有完整回答，0 次没有回答（没有回答按“没人”算，不进下表）。

| 门槛 | 道别/叫停后误接 | 其他误接 | 提问后没人接 | 其他没人接 | 接错人 | 单个对话误接最多 | 第 95 百分位 |
|---|---|---|---|---|---|---|---|
| 0.05 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.10 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.15 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.20 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.25 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.30 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.35 | 4 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.40 | 2 | 4 | 0 | 0 | 0 | 1 | 1 |
| 0.45 | 1 | 3 | 0 | 6 | 0 | 1 | 1 |
| 0.50 | 1 | 1 | 0 | 14 | 0 | 1 | 0 |
| 0.55 | 1 | 1 | 0 | 18 | 0 | 1 | 0 |
| 0.60 | 0 | 1 | 0 | 22 | 0 | 1 | 0 |
| 0.65 | 0 | 0 | 0 | 25 | 0 | 0 | 0 |
| 0.70 | 0 | 0 | 0 | 29 | 0 | 0 | 0 |
| 0.75 | 0 | 0 | 0 | 29 | 0 | 0 | 0 |
| 0.80 | 0 | 0 | 0 | 29 | 0 | 0 | 0 |
| 0.85 | 0 | 0 | 0 | 30 | 0 | 0 | 0 |
| 0.90 | 0 | 0 | 0 | 31 | 0 | 0 | 0 |
| 0.95 | 0 | 0 | 0 | 31 | 0 | 0 | 0 |

按规则（最低的一档：道别、主人叫停之后的误开口为 0，其他“不该开口”的地方误开口不超过 2%）选出 `startAt` = 0.65。它还没有生效：要由人写进 config.ts 和上面“记录的门槛”。

<!-- data {"bench":"start","part":"tuning","hash":"b6acea6ca6aa867e","model":"jev-latest","chosen":0.65,"answered":63,"outages":0} -->
<!-- /friends:start:tuning -->

<!-- friends:continue:tuning -->
## CONTINUE（该谁接着说）：调门槛部分

模型 `jev-latest`，问法 hash `9b84151362cd2f42`；每个“是”都按 0.5 读（不扫门槛），叫停按模型自己的回答逐个对话重放。644 轮：问了 638 次（6 轮因为另一位被叫停，没有问），0 次没有可用的回答（按“没人”算，叫停不变，照样计分）。

| 和标注一致 | 提问后没人接（或接错人） | 道别/叫停后还接话 | 单个对话误接最多 |
|---|---|---|---|
| 586 / 644（91.0%） | 1 / 172 | 2 / 69 | 5 |

<!-- data {"bench":"continue","part":"tuning","hash":"9b84151362cd2f42","model":"jev-latest","yes":0.5,"counts":{"turns":644,"calls":638,"skipped":6,"unansweredCalls":0,"agree":586,"questions":172,"unanswered":1,"stops":69,"afterStop":2,"falseMax":5}} -->
<!-- /friends:continue:tuning -->

<!-- friends:continue:heldout -->
## CONTINUE（该谁接着说）：留出部分

模型 `jev-latest`，问法 hash `9b84151362cd2f42`；每个“是”都按 0.5 读（不扫门槛），叫停按模型自己的回答逐个对话重放。671 轮：问了 665 次（6 轮因为另一位被叫停，没有问），0 次没有可用的回答（按“没人”算，叫停不变，照样计分）。

| 和标注一致 | 提问后没人接（或接错人） | 道别/叫停后还接话 | 单个对话误接最多 |
|---|---|---|---|
| 599 / 671（89.3%） | 4 / 164 | 5 / 62 | 5 |

- agree：PASS（599 ≥ 591）
- unanswered：FAIL（4 ≤ 2）
- after_stop：FAIL（5 ≤ 4）
- false_continues_max：FAIL（5 ≤ 4）

<!-- data {"bench":"continue","part":"heldout","hash":"9b84151362cd2f42","model":"jev-latest","yes":0.5,"counts":{"turns":671,"calls":665,"skipped":6,"unansweredCalls":0,"agree":599,"questions":164,"unanswered":4,"stops":62,"afterStop":5,"falseMax":5},"verdicts":[{"key":"agree","count":599,"min":591,"ok":true},{"key":"unanswered","count":4,"max":2,"ok":false},{"key":"after_stop","count":5,"max":4,"ok":false},{"key":"false_continues_max","count":5,"max":4,"ok":false}],"passed":false} -->
<!-- /friends:continue:heldout -->
