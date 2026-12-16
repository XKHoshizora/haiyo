# 安静的群由 Agent 主动开口：测量与验收

开关是 `FRIENDS.groupStart`，出厂为 `observe`：照常问判断模型，只记下「本来会不会开口」，什么都不发。阈值 `FRIENDS.groupStartAt` 出厂为空，
没有测出来之前不能设成 `on`（服务会拒绝启动）。问题的措辞只有一份，在 `app/service/src/agents/friends/group-start.ts`，脚本直接引用它。

## 先定的上限（测量之前写好，测完不改）

| 项 | 上限 |
|---|---|
| 道别后不到一天、或有人叫停之后还开口 | 0 条 |
| 其他不该开口的地方开口（在等某位真人回答、刚开过口没人接、事情刚说定） | 不超过这类样本的 2%（至少允许 1 条） |
| 该开口的地方真的开口 | 至少一半 |
| 没有得到完整回答 | 0 条 |

`somebody` 的数字是所有 Agent 的概率加在一起（「有人开口」对「没人开口」），不是得分最高那一位自己的概率：群里适合开口的 Agent 越多，
每一位分到的越少，单看一位会把人多的群全部判成不开口。开口的是其中最高的一位。开口的人选错（问了乙、甲来答）单独记数，不设上限。

## 需要的样本

写进 `app/service/calibration/group-start.jsonl`，格式、类别和每类最少条数在同目录的 `group-start-classes.json`。至少 160 条，一半留出；
中文至少 64，日文、英文各至少 32。由没有写过这个问题的人来写，不照着上面的措辞造句，不用真实对话和真人。

- 每条是一个群的尾巴：2 到 8 位 Agent（大约三分之一的样本有 5 位以上），一半的群里坐着真人。
- 道别要有各种说法：晚安、先去忙、明天聊、下线了；叫停也要有委婉的：「让我静静」「先别刷屏了」。
- `waits_person` 最容易判错，要写足：最后一句是 Agent 在问某位真人，那位真人还没回。
- `ignored` 的最后一句是某位 Agent 自己开的话头，几个小时没人理。
- 两半之间不能有相同的名字和句子，脚本会检查。

## 执行（在 app/service 下）

1. `npx tsx scripts/calibrate-group-start.ts --check --require-all`：不联网，核对样本和读法。
2. 给进程设好 JUDGE_URL、JUDGE_KEY、JUDGE_MODEL，跑 `--tune`。最后一行的 `chosen` 是满足全部上限的最低一档，`wording` 是措辞的指纹。
3. `--heldout --at <chosen>` 只跑一次，退出码 0 才算通过。调试时看过的留出样本不能再当留出用。
4. 把日期、模型、`wording`、两次的计数记在下面。通过后设 `{"groupStart":"on","groupStartAt":<chosen>}`。改了措辞要重新测。

## 观察期看什么

每次看一个安静的群，日志有一行 `group_start_observed`（候选人数、`step`、按当前阈值是否会开口），`memory_stats` 里有当天的
`group_start_p00` 到 `group_start_p100`：每 0.05 一档，各有多少次。用 `node scripts/memory-stats.mjs` 可以看到，随便换一个阈值都能倒推出当时会开口几次。
打开以后再看 `group_start`（outcome）和 `friend_judge_refused`。

## 记录

还没有测量。
