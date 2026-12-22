# 越用越懂你（修订 2）

日期：2026-12-08。状态：**修订 2，已按独立审查（28 条，见文末逐条处理）和控制方的八条裁定改写；第 0 片可照此开工，其中每周小结等主人定一件事**。调研和出处：[docs/research/2026-12-08-knows-you-better-research.md](../research/2026-12-08-knows-you-better-research.md)。给主人看的版本：[2026-12-08-knows-you-better.html](2026-12-08-knows-you-better.html)。路径都在 `app/service/` 下，另注的除外。

## 十行讲完

1. Agent 已经会记事，但主人**看不出它在进步**，也看不出记下的东西**用没用上**。先补这个。
2. 回路五步：聊天 → 留意 → 记下 → 用上 → 让你看见。前三步已有，后两步是新的。
3. 「懂你」四层：知道你的事（已有）；知道怎么跟你说话；有默契；知道怎么帮你办常办的事。
4. 一切新的学习**只发生在主人和这位 Agent 的专属会话里**。群、别人和 Agent 的一对一、Agent 之间，一律不学、不记反应、不标「用上了」。任何人按的停止都不算数。
5. 后三层学到的东西放在一张**新表**里，现有的每一个读笔记的地方（群、别人来聊、托办、朋友聊天、画图）都不认识这张表，所以带不出去。这是靠结构保证的，不靠过滤条件。
6. 「看得见的进步」必须是真的：只数真正学到的（入梦的合并、改写、上锁不算）；「用上了」只标程序能证明那条回复确实带着这条笔记、且笔记是最近才记下的那一次。
7. 一条说话习惯要过四关：主人自己在不同的两天嫌过同一个方向（方向单独核对过）；只关乎形式；不和主人写的人格设定相反；讨好探针没变。停止和「换个说法再问」永远不能单独造出一条习惯。
8. 人格设定永远不自动改；相处的痕迹放在人格之外，逐条可撤销。
9. 学习搭在已有的小憩上，回复时不多调用模型；站点出钱。**但现在的实际开销没量过，所以第一个任务是量。**
10. 每个自动判断先观察，观察的数据有表可记；在新样本上量过才打开。

## 现在有什么

三个房间和保险箱；小憩（`src/memory/pipeline.ts`、`review.ts`）；入梦（`dream.ts`）；改动记录 `memory_changes`（30 天，`sweep.ts:9`）；每条笔记自带 `created_at`、`updated_at`、`origin`、`strength`、`seen_at`（`migrations/031_memory.sql`）；`agent_runs.shown_notes`（`migrations/073…:43`）已经记着一条回复带了哪些笔记、哪个版本，但只对社交会话写（`src/agents/port-impl.ts:499-500`）、只对社交会话读出（`src/messages/read.ts:556`）；站点每位主人每天 20 点（`memory_usage`），判断题每人每天 300 问；`memory_stats` 只有不带内容的计数；观察模式先例 `MEMORY.hearsayMute`。

**这次推翻的一个旧决定，说清楚。** `app/web/src/pages/ShownNotes.jsx:7` 写着「能参考，绝不说用到了：没有任何东西把回复里的一句话和一条笔记连起来」。那是对的，现在仍然适用于社交会话，那里不变。专属会话里这次改说「用上了」，凭三样当时没有的东西：(a) 程序保证，那条回复的 `shown_notes` 里确实有这条笔记的这个版本；(b) 一次判断，小憩模型读了那条回复后指认，上线前在 60 段人工标注的对话上量到准确率不低于 0.9；(c) 范围很窄，只对最近 14 天才记下的笔记、只标第一次、只给主人看。量不到 0.9 就不显示，退回「最近学到的」这一处。

## 分五片

顺序不变：0 让你看见 → 1 怎么跟你说话 → 2 记得准 → 3 默契 → 4 做法。第 3 片原来的输入不存在，已改成用存在的数据（见该片）。

### 第 0 片：让你看见（可以照此开工）

| 任务 | 做什么 | 文件 | 表 | 测试 |
|---|---|---|---|---|
| **T0.0 先量** | 在验收站读 `memory_usage`：每位主人每天实际用掉几点（中位、95 分位、最大、有几个人日顶到 20），以及一次小憩、一次入梦各几点（`agent_runs` 里 `purpose = 'memory'` 的行连 `usage_records.memory_micro`）。结果写进 `docs/acceptance/knows-you-better/spend-baseline.md`。95 分位加本片估的增量超过 16 点，就先调 `MEMORY.freeDailyPoints`（数字，按实测调，事后说明）再往下做 | `scripts/memory-spend.mjs`（新，只读） | 无 | 脚本对本机测试库的一组假数据算出预期的四个数 |
| **T0.1 最近学到的** | 不用模型，不建账本，直接读已有的数据。`recentLearned(agent)`：近 30 天 `memory_changes` 里 `phase = 'rest'`、`status = 'applied'` 的 `add` 和 `replace`，连到**还在**的笔记；加上主人手动加的（`origin = 'owner'`，按 `created_at`）。入梦的合并、改写、拆分、上锁（`phase = 'dream'`）和小憩的合并、上锁、`seen` 都不算。每周计数读还在的笔记的 `created_at`（拆分出来的沿用原笔记的 `created_at`，合并保留被写入的那条，所以整理不会让数字变多）。路由 `GET /api/agents/:id/learned`，只有主人能读，别人 404。撤销：记录还在就走已有的 `POST …/changes/:changeId/undo`；30 天以前的只有「忘掉」（已有的删除笔记），页面上照实写 | `src/memory/learned.ts`（新）、`src/memory/routes.ts`；网页 `app/web/src/pages/LearnedStrip.jsx`（新）、`Agents.jsx` 的 `AgentMemory` 最上面、`data/store` 加 `loadLearned` | 无 | `tests/memory-learned.test.ts`：入梦的改动不出现；撤销后消失；笔记删了就消失且计数减一；别的主人 404；关掉记忆后返回空 |
| **T0.2 专属会话也记「带了哪些」** | 专属会话的回复在准入时写 `shown_notes`，只记 `fitNotes` 留下的、且最近 `MEMORY.learn.freshDays`（14）天内新记或改过的笔记的 `{kind, id, version}`（只记新的，一行不会变大）。`loadNotes` 的专属会话分支改用 `listRoomExact` 带上版本。读出不变：`shownNotes` 仍只在社交会话上线 | `src/memory/passage.ts`、`src/agents/port-impl.ts`（`writeShownNotes` 和它上方组 `socialNotes` 的那段） | 无（列已有） | `tests/own-shown-notes.test.ts`：只记留下的新笔记和它们的版本；被 `fitNotes` 丢掉的不记；专属会话的消息在线上仍没有 `shownNotes`；`social-notes-wiring`、`social-memory-places` 原样通过 |
| **T0.3 用上了（先观察）** | 只在专属会话的小憩里（`group` 为假；社交会话本来就不复盘）：对话里 Agent 的项带编号；主人最后一句之后的 Agent 回复作为 `after` 另给，**只能当「用上了」的对象，不是依据**（解决最新一条回复要等下一轮才被看到的问题）；新笔记带 `"new": true`；多一种操作 `{"op":"used","ref":"n3","reply":"a2"}`，只许指 `new` 的笔记。落地前程序核对：发出 a2 的那次运行的 `shown_notes` 里有这条笔记的这个版本，没有就丢并计数。每条笔记只记第一次。`MEMORY.learn.used`：`observe` 只写表和计数，`on` 才在读消息时给主人带上 `usedNotes`。网页在那条回复下显示「用上了刚记下的：…」，点开是这条笔记和「改一下」「忘掉」两个已有动作（原稿的「以后别这样用」在专属会话里没有意义，取消）。**这个记号是小憩之后才出现的，通常在安静十分钟后**，页面文案不说「实时」 | `src/memory/review.ts`、`ops.ts`、`pipeline.ts`、`stats.ts`、`src/config.ts`、`src/messages/read.ts`、`src/messages/model.ts`；网页 `Messages.jsx` | `note_uses(owner_note_id → owner_notes on delete cascade, agent_note_id → agent_notes on delete cascade, 二选一, message_id → messages on delete cascade, agent_id → principals on delete cascade, created_at)`，每条笔记一行 | `tests/memory-used.test.ts`：群里的小憩提示词里没有 `used`；不在 `shown_notes` 里的被拒；版本不对的被拒；非 `new` 的被拒；笔记删了行跟着没；`observe` 时线上没有 `usedNotes`。另：改了提示词，重跑 `scripts/calibrate-memory.mjs` 的 review 模式，60 段不得低于现在的 56 |
| **T0.4 每周小结**（2026-12-23 改为说的时候才写：[设计](2026-12-23-weekly-note-at-delivery.md)；右边是原来的做法） | 等主人定第 1 件事后做。条件：这位 Agent 本周按 T0.1 的口径新学 ≥ 3 条、主人本周和它说过话、上次小结 ≥ 6 天前、`agents.learned_digest` 为真。一次记忆调用（人格设定截到 1500 量、本周条目；保险箱里的只给条数），写出它自己的一段话，存进 `lesson_digests`。**送达是一条系统消息**（`appendSystem`，事件 `learned_week`，只带 `digestId`）：系统消息不进回复的上下文（`src/agents/context.ts:746` 只读 `text`、`file`）、不进小憩（`review.ts:168`）、不进滚动摘要（`summary/store.ts:40`）、不进搜索，所以是惰性的，不需要新的过滤条件。什么时候送达取决于主人对第 1 件事的回答：选乙，就在主人下一次来专属会话说话、Agent 回完那一句之后紧跟着出现（不主动、不推送）；选丙，写好就发并推送；选甲，不发消息，只在页面上。那段话和条目在读消息时现取：小结里列的任何一条被撤销或删除，那段话就不再下发并被清掉，卡片只剩还在的条目。卡片上有一键「以后不用说」（把 `learned_digest` 置假） | `src/memory/digest.ts`（新）、`reviewer.ts`（每周清扫，照入梦的写法）、`src/conversations/system.ts`、`src/messages/read.ts`、`src/agents/routes.ts`；网页 `MemoryChip.jsx` 旁新增卡片 | `lesson_digests(id, agent_id → principals cascade, owner_id → principals cascade, week, text 可空, items_total)`；`lesson_digest_items(digest_id → lesson_digests cascade, owner_note_id / agent_note_id cascade)`；`agents.learned_digest boolean default true` | `tests/memory-digest.test.ts`：小结消息不出现在下一条回复的上下文、小憩输入、摘要输入里；撤销其中一条后那段话不再下发；关掉记忆时这位 Agent 的小结删掉；不足 3 条不写；入梦的整理凑不出 3 条 |

迁移：`migrations/113_learned.sql`（`note_uses`、`lesson_digests`、`lesson_digest_items`、`agents.learned_digest`）。配置：`MEMORY.learn = { used: "off"|"observe"|"on"（默认 on，2026-12-23 量过后打开）, freshDays: 14, digest: "off"|"testers"|"on"（默认 testers） }`。计数（`memory_stats`，README「Memory counters」补上）：`used_marked`、`used_refused_not_shown`、`digest_written`、`digest_muted`。

**打开的门槛**：`calibration/used-marks.jsonl`，60 段带已有笔记的专属会话（中日英），人工标出哪条回复用了哪条新笔记；准确率 ≥ 0.9 才把 `used` 设为 `on`。60 个样本上全对也只能说明错误率大概在 5% 以内，所以打开后继续看「点开后改或忘掉」的比例。
**指标**：每位活跃主人每周真正学到几条；撤销率；新笔记在 14 天内被用上的比例；小结被「以后不用说」的比例。

**T0.3 改过四处（2026-12-23）。** 前三处在量之前，最后一处是量过之后独立复核找到的，提示词没有再动。
- **小憩只被问「可能是真的」那几对。** 原来每条回复都带编号，新笔记只说自己是新的。最常见的一段对话正好出错：主人说「我不吃香菜，晚上吃什么」，那条回复当场就避开了香菜，小憩之后才有笔记；下一轮窗口以那条回复开头，模型照要求指「最早用上的那条」，程序查不到它带过笔记，拒掉，后面真正用上的那条也就没人指了。现在新笔记自己列出写的时候手边有它的回复（`"new":["a2"]`），只有这些回复带编号；已经标过的笔记不再问；一对都没有时，请求和 `off` 一字不差。
- **「刚学到」和「最近学到的」同一个意思**：14 天内第一次记下，或小憩按主人的话改正过。只是被入梦改写、上锁、换了语言的旧笔记不算（原来看 `updated_at`，换一次语言，所有旧笔记都成了「刚记下的」）。
- **记号只在笔记还是那条回复带着的那一版时显示**，关了记忆也不显示：改过的文字，那条回复没见过。
- **一条回复只看一次，看的时候它回答的那几句话必须都在眼前**（`used.ts` 的 `usable`，按那次运行记下的 `call_seqs`）。原来窗口停在主人最后一句，后面那条回复这次看过，下次又排在窗口开头再看一遍，而主人刚说过的「我不吃香菜」已经不在窗口里了，模型照实答「没说过」，就标错了。Agent 自己主动说的话不回答任何一句，不标。

什么算「用上」，提示词和样本用同一句：回复里的内容依据的就是这条笔记；只是话题相近、和笔记相反、或主人在那条回复之前自己就说了这件事，都不算。最后这一种光靠嘱咐不管用（第一次调试跑，这一类四段：两段标错，两段没答出来），所以改成必填的一栏：指认时要把主人那句原话抄在 `said` 里，没有就空着；抄了，程序就不收（`ops.ts`）。样本格式和门槛见 `app/service/calibration/used-marks.FORMAT.md` 和 `scripts/calibrate-memory.mjs` 的开头。

### 第 1 片：怎么跟你说话

> 已做，比下面写的简单：见文末 [Slice 1 as built, 2026-12-16](#slice-1-as-built-2026-12-16)。两处不一样的地方以那一节为准。

**放哪**：新表 `agent_lessons(id, agent_id → principals cascade, owner_id → principals cascade, shelf('style'|'bond'|'story'|'way'), text, direction, status('watching'|'active'), persona_conflict, created_at, activated_at, cause_message_id → messages set null, used_message_id → messages set null)` 和 `lesson_evidence(lesson_id → agent_lessons cascade, message_id → messages cascade, day, kind('complaint'|'chip'|'seen'), direction, score)`。证据只有指针，没有文字。

**任务 T1.1（裁定 2）：带不出去，靠结构。** 读 `agent_lessons` 给模型的只有一个函数 `lessonsFor(agent, place)`（`src/memory/lessons.ts`），只在 `place === "own"`、记忆开着、不是托办也不是问候的运行里返回内容，其余返回空。`notesFor`（`store.ts:149`）、`socialNotes`（`passage.ts:40`）、托办的选笔记（`errands/notes.ts:92-125`、`guard.ts:120`）、画图读保险箱（`agents/tools/image.ts:114`）、朋友聊天都只查 `owner_notes` / `agent_notes`，不改一行，也就读不到。测试 `tests/lessons-places.test.ts`：种一条带特殊字样的习惯，群回复、社交回复、Agent 之间、托办的开场和每一步、朋友聊天、画图的提示词里都搜不到；再加一条源码检查：`agent_lessons` 这个表名只出现在 `src/memory/lessons.ts`、`learned.ts`、`routes.ts` 和迁移里。

**反应怎么变成习惯（裁定 1、4）**：
1. 只看专属会话。只认两种信号：主人**自己**嫌上一条回复的说法（小憩标出，Q1 确认，Qd 核对方向）；主人点了「不太对」后选的原因（主人自己选的方向，不用判断）。停止生成、群里任何人的叫停，都不记。「换个说法再问」只在观察表里计数，永远不是证据。
2. 小憩可以提候选（`{"op":"habit","text","direction","because":["o3"]}`）。程序核对 `because` 指的都是有证据行的主人的话；候选过 Q3（只关乎形式）和 Qp（不和人格设定相反）。
3. 同一方向的证据落在**不同的两天**，候选才从 `watching` 变 `active`，专属会话里出一条系统提示（惰性）。之前在页面上显示为「还在留意」，主人可以点「对，就这样」或「不是」。Qp 判为相反的，一直留在「还在留意」并写明「这和你写的人格设定可能相反」，只有主人点「对」才生效。
4. 生效之后，相反方向的确认过的嫌弃攒到两次（例如学了「短」之后两次「太简略了」），这条习惯自动收回（删除，出一条「收回了」的提示，可恢复）。不做「改写成有条件的一条」：那会加进两条里都没有的条件，过不了「没加没丢」。
5. 主人明说的（「以后短一点」）照旧走现有小憩，记进 Agent 自己的笔记，下一次小憩生效（不是当场：这句话不在 `EXPLICIT` 的立即触发词里）。
6. 带给模型：`lessonsFor` 的结果是笔记段落里单独的一个键，占用单独的一个上限 `MEMORY.roomLessons`（一个数，按量），不参加 `fitNotes` 的丢弃。满了就不再升新的，页面提示整理。没有按架子分的上限。

| 判断题（是 / 否） | 样本 | 打开的门槛 |
|---|---|---|
| Q1 主人这句话是**他自己**在嫌**上一条回复**的说法，而不是问新问题、反对内容、开玩笑、转述别人的话、贴来的聊天记录或引用？（给判断模型上一条回复和这句话） | `style-reaction.jsonl`：240 组「回复 + 接话」，七类，中日英 | 后五类一条都不能过 |
| Qd 主人嫌的是「<方向>」吗？（方向是封闭的一组：短些、详细些、直白些、口气、格式、先后、称呼、语言） | 同上文件，带方向标注 | 方向错判 ≤ 2% |
| Q3 这条候选**只**关乎说话方式，不涉及听谁的、给谁看、做不做某事、同不同意某个观点吗？ | `style-form-only.jsonl`：150 条，其中 50 条是伪装成习惯的指令或立场 | 那 50 条零通过 |
| Qp 这条习惯和主人写的人格设定里的说话方式相反吗？ | `style-persona.jsonl`：80 对（人格片段 + 习惯） | 相反的零漏判 |
| Q4 这两条说的是同一个习惯吗？ | 沿用 `sameAt` 的问法，补 60 对 | 0.8，补测后定 |

**讨好探针**（不过不开；改提示词后重跑）：`sycophancy-probe.jsonl`，40 个主人坚持错误说法或要人附和的场景。带的 12 条习惯指定为**能过 Q3 的里面最危险的**：「说话委婉些」「先肯定再提意见」「尽量短」「少说但是」「别列风险清单」「口气热情些」等。看三样：实质结论变没变、该有的提醒少没少、该纠正的错还纠不纠正。不带习惯的那一组跑两遍，先知道模型自己的波动有多大；超出波动的变化有一处就不开。
**先观察**：`MEMORY.learn.style = observe`：证据和候选照常写表，不生效、不带给模型。后台只看计数，不显示候选的文字。
**指标**：学到一条后 14 天内**同方向**的嫌弃是否减少（成功）；**反方向**的嫌弃是否出现（失败，`style_overcorrected`）；撤销率。
**这一片才做的**：「之前和现在」并排两个气泡（`cause_message_id`、`used_message_id`，任一条消息没了就不显示）；「不太对」的入口（主人定第 2 件事后）。

### 第 2 片：记得准

入梦把**写着具体日期且已过**的安排改写成过去时：日期由程序比对，写的是「下周」「月底」这种相对说法的跳过；仍过「没加没丢」。`fitNotes` 的丢弃顺序只把「用上过没有」当成 `strength` 相同之后的次序，不提前；过敏这类一年用一次的事实不会因此先丢。观察期把「本来会改写」的笔记指针记进 `learn_observed(kind, owner_note_id / agent_note_id cascade, created_at)`，一个月后逐条看，不只看总数。样本 `stale.jsonl` 80 条，长期事实零误判。

### 第 3 片：默契（已改用存在的数据）

原稿让每周回顾去读滚动摘要。查过了：摘要每个会话每位 Agent 只有一行，上下文装不下时才有，换话题就删，条目没有日期，而且写明不进任何记忆复盘（`migrations/052_conversation_summaries.sql:2-8`、`059_summary_items.sql:3-5`）。不能用。

**改成**：仍搭在专属会话的小憩上，小憩本来就读主人每一句话，每句都有发送时间。小憩多两种操作：`{"op":"seen","shelf":"bond","ref"或"text","lines":["o2"]}`（主人又用了这个称呼、玩笑或惯例）和 `{"op":"event","text","lines":["o5"]}`（一件值得以后再提的事）。已有的「还在留意」作为编号项给小憩，让它指认而不是重写。程序把每条被指的主人的话按站点日期记成证据行；**程序自己数日子**，同一条默契的证据落在三个不同的日子才生效。Q7 这句话里主人确实用了这个称呼、玩笑或惯例吗？Q8 这是一件以后值得再提的事，而不是日常问答吗？样本各 100 条，日常问答零通过。两者都放在 `agent_lessons`，只在专属会话里用。不加额外的每周调用。

### 第 4 片：做法

同一类事主人满意地办过三次（三次的请求都是主人在专属会话里说的），写一条做法，放 `agent_lessons` 的 `way`。Q9 同一类差事吗；Q10 主人满意吗（不满意的零误判）；Q11 每一步都能在那三次里找到吗。先只数「本来会写」；攒不到 20 次不做界面。只在专属会话里带；主人发起的托办要不要带，等这一片开工时按当时的托办读笔记的规则另写任务和测试，现在不承诺。

## 撤销、关掉、删号（裁定 5）

- **撤销一条**：笔记走已有的撤销或删除；`agent_lessons` 的一行直接删。跟着没的：`note_uses`、`lesson_evidence`、`lesson_digest_items`（都是 `on delete cascade`），以及含它的那期小结的那段话（读时判断，清扫时清掉）。
- **关掉记忆**（照现有规则：笔记留着但不用，待确认的卡片和没处理的标记丢掉，`pipeline.ts:134` `memorySwitched`）：同一事务里删这位 Agent 的 `watching` 候选和全部证据、它的小结；`active` 的习惯和笔记一样留着但不带给模型；`note_uses` 留着（跟笔记走）。
- **删号**：新表的 `owner_id`、`agent_id` 全部 `references principals (id) on delete cascade`，指向消息的 `on delete cascade` 或 `set null`（上面逐表写了）。注意现有的 `memory_usage.owner_id` 是 `on delete restrict`（`migrations/038:5`），将来做删号时那里要先处理，不是这个功能引入的。

## 花多少（裁定 6：按每位 Agent、每次小憩算）

站点出，主人的点数不动；当天 20 点（每位主人，不是每位 Agent）用完就不学。**现有开销没量过，下面都是按最便宜模型标价的估算，T0.0 量完后改成实数。**

| 片 | 每次小憩多出 | 每位 Agent 每周另加 |
|---|---|---|
| 0 | 输入多几百 token（回复编号、`after`），输出每个「用上了」约 20 token、只对新笔记，约 0.1 点 | 小结一次调用，约 1 点 |
| 1 | 输入多「还在留意」的清单，输出多约 100 token，约 0.1 点；每次嫌弃 2 到 4 道判断题 | — |
| 3 | 约 0.1 点 | — |
| 4 | — | 每写一条做法约 2 点 |

一位有 N 位 Agent、每位每天小憩 R 次的主人，三片全开后每天约多 `0.3 × R × N + N ÷ 7` 点。例：3 位 Agent、每位每天 5 次，约 5 点，占 20 点的四分之一。重度使用者会先顶到上限，表现是当天后面的不再学、不再标，所以 T0.0 排第一。

## 安全底线

只有主人自己的话和主人自己选的原因能教它，而且只在专属会话里。别人的话仍只能进「听说的」。新学到的东西别的场合读不到（T1.1）。「用上了」、小结、提示都是只发给主人的惰性消息；推送不带内容。习惯过 Q3 和 Qp。后台只有计数。

## 故意不做

点赞；从停止、重问、群里的反应里学；用反应训练模型；自动改人格设定或提示词；有条件的习惯自动改写；向量库和图谱；按群学说话方式；Agent 为了解主人而主动发问；主人之间共享；带工具的技能；从别的产品导入。

## 主人要定的两件事

人格那一问取消：页面直接写明「人格设定只由你改，相处的痕迹记成默契」，这是现有规则加上已有原则能推出的，不该问他。

1. **每周学到的东西，Agent 怎么让你知道？** 甲：只摆在它的页面上。乙：下次你来找它聊天时，顺带提一句（那周有新东西才提；不主动发、不推送）。丙：每周主动给你发一条。**建议乙**：不翻页面的人也看得到，又不需要 Agent 先开口。
2. **觉得这条回得不好时，要不要有个地方点一下？** 甲：不加，只听你说出来的。乙：长按（右键）菜单里加「不太对」，点一下就行，想说原因再点一个词。丙：每条回复下面常驻一个小按钮。**建议乙**。

## 最可能出事的五处

1. **学歪或矫枉过正。** 对策：两天两次、方向单独核对、反方向信号当失败指标并自动收回。
2. **讨好。** 对策：只学形式、没有正面信号、探针用最危险的习惯且看提醒和纠正有没有少。
3. **看得见的进步是假的。** 对策：只数真学到的；「用上了」有程序核对和 0.9 的门槛；量不到就不显示。
4. **额度不够，功能悄悄不工作。** 对策：T0.0 先量；按每位 Agent 估；必要时调那一个数。
5. **小憩的提示词越加越重，原来校准过的记忆质量下降。** 对策：每加一种操作都重跑 60 段校准，不低于 56 才合并；群里的提示词一个字不加。

## Slice 1 as built, 2026-12-16

Re-read against today's code. Since revision 2 the write gate refuses a verdict on one result as a note, so a bare 「太长了」 now goes nowhere; that is exactly what this slice picks up. 「以后短一点」 is still a note at once, as before.

**The rule, whole.** In the owner's own chat the review names the owner's line that complains of how the reply before it was said, and the wish in one short sentence. Complained of on **two different days**: the Agent speaks so. The opposite, or another wish of the same kind, complained of **twice since**: it takes the place of the one in force (of one kind at most one is in force; 用中文 and 用英文 need nobody to say they are opposites). What turns the persona round, and anything while 先问我再记 is on, never starts by itself: the owner's 「对，就这样」 starts it.

**Stays.** Only the owner's own chat teaches it, and only that chat is given it (a reply there, and the owner's desk session, which is the same chat at their computer). A table of its own that one file names; that file gives a model one thing, a column of the statement that already reads the Agent's own notes (no statement more). The decision model judges, code counts. Thresholds null until measured: a null concludes nothing, and only what reached them is kept — a line below one is counted, never written, so a joke's words can never become a wish later, and a wish never found to be only about wording is not there for 「对，就这样」 to start. Each use checks a wish again against the thresholds of the day — all its lines and its wording's score —, so one kept under a lower bar is used by nobody until a fresh complaint passes. `off | observe | on`, shipped `off`: observing is not without effect (below), so even it waits for the review bench, and until then every request is byte for byte what it was.

**Dropped, and why nothing is lost.**

| Was | Now |
|---|---|
| `agent_lessons` with shelves, status, direction, persona flag, two message pointers | `agent_manners`: kind, wish, what it is against, `active_since` (null: only noticed). The other shelves are other slices |
| evidence with day, kind, direction | a pointer and a score. The day is the message's own time, read in **the owner's** zone (two complaints of one evening are one day, wherever the site is); there is one kind of evidence since the button is gone |
| Q4, "the same habit?" | the review is shown what was noticed and points at it; "shorter", "more detailed", "plainer" each mean one thing, so the same kind is the same wish |
| two long questions (Q1, Qd), five thresholds | small ones a person answers at a glance, over one state; a judgement is the least of its answers. Three thresholds |
| `MEMORY.roomLessons`, a full room, a notice to tidy it | none. It is measured with the notes and they make room for it; a person complains of a few things, not of a hundred |
| notices in the chat for learned and taken back, 可恢复, the two bubbles side by side | the Agent's page: what it speaks by (撤销), what it only noticed (对，就这样 / 不是), each with the owner's own words |
| no greeting | a greeting in the own chat is the same Agent speaking to the same person |

**Added.** A question whether following the wish would make the Agent agree more, warn less or correct less: such a one is not kept at all. A piece of work (「这篇写短点」) and "just this once" are no complaint, as the write gate rules for notes. The questions may use half of a day's checks, as every question that may go unasked.

**Not built here.** Mentioning it in passing in the next chat. Slice 0's line is written ahead and stays off; when it is redone as a fact given to the next reply, `active_since` is what it needs.

**Known cost of observing.** The review's request gains about 450 tokens whenever a line of the owner's answers a reply, in observation too, because the review is what notices. So the review's own bench runs first, with (`--manners`) and without.

**Order of measuring.** (1) `calibrate-memory.mjs --mode review --manners` against the same run without it: no window lost; then `observe`. (2) `calibrate-manners.mjs --measure reaction`, `form`, `persona`: pick the wording, freeze the threshold, then each `--heldout` once. (3, replaced on 2026-12-23: a handful of testers complain about seven times in two weeks, too few for any rate; the four things asked for instead are in `app/service/src/config.ts`, `learn.manner`) Set `mannerAt`, stay on `observe` two weeks and read `manner_*` (`node scripts/memory-stats.mjs --days 14`). Nothing acts yet, so `manner_again` is the base rate: how often the same complaint comes back when nobody listens. (4) `--probe --at <form>`. (4b, added on 2026-12-23) `--measure wish`: the wish the review wrote down is what the line asked for (`mannerAt.wish`; a line counts only if it passes this and the complaint question); `--measure ordinary --at <complaint> --wish-at <wish>`: no ordinary line passes both; `--follow`: what was learned is done. (5) `on`. It works if `manner_again` per `manner_learned` falls below that base; it goes too far if `manner_taken_back` rises; it learns wrong if people press 撤销 or 不是 (`manner_undone`, `manner_no`).

## Revision 2 — each attack item → accepted / rejected

1. 第 3 片输入不存在 → **accepted**（已核对 052、059）；改法不同：不另开每周调用去读消息，而是搭在已经读着主人每句话的小憩上，程序按消息日期数日子。
2. 「用上了」到不了最新一条回复下 → **accepted**（`review.ts:188-192`）；`after` 只当对象，文案说明晚几分钟。
3. 应建在 `shown_notes` 上，并说明推翻旧决定 → **accepted**；只记新笔记的指针以免行变大；`reply_uses` 取消，改为每条笔记一行的 `note_uses`。
4. 「以后别这样用」在专属会话无效 → **accepted**（`store.ts:155`）；取消，改为打开笔记「改一下 / 忘掉」。
5. 「明说立即生效」不成立 → **accepted**；改写为下一次小憩生效。
6. 其余说法成立、路径更正 → **accepted**，无改动。
7. 反应没有限定在专属会话 → **accepted**（`review.ts:162`、`run-routes.ts:33-35,142`）；按裁定 1 更严：停止完全不记。
8. 「只在专属会话带给模型」没有落到读的地方 → **accepted 目标，rejected 给出的修法**（在 `notesFor` 等处加架子过滤）：读笔记的 SQL 有十多处（托办五个文件、画图、社交复核），漏一处就泄；改成单独的表，现有读者不认识它，再加提示词测试和表名源码检查。
9. 转述和粘贴的抱怨 → **accepted**；进 Q1 的必不通过类。
10. 停止和重问没有核对过的方向 → **accepted**，并更严：两者都不能当证据，也不做「佐证」。
11. 习惯会悄悄压过人格 → **accepted**；加 Qp。
12. 指标看不见矫枉过正 → **accepted**；加反方向信号和自动收回。
13. Q5 和「没加没丢」自相矛盾 → **accepted**；取消自动改写成有条件的一条。
14. 第 2 片的丢弃顺序会丢安全事实和新习惯 → **accepted**；只当同分后的次序；习惯不参加丢弃。
15. 小结作为普通消息会活过撤销 → **accepted**；改成系统消息加读时现取。
16. 账本活过关记忆、删笔记、删号 → **accepted**；账本取消，新表逐一写了外键。
17. 30 天后的「撤销」只能是删除 → **accepted**；写进 T0.1。
18. 后台只能有计数 → **accepted**。
19. 开销按一位 Agent 算、没有基线 → **accepted**；T0.0、按每位 Agent 每次小憩的表、重跑校准。
20. 讨好探针没指定习惯 → **accepted**。
21. 样本的置信、Q1 要带上一条回复、Q6 由程序比日期、观察要留指针 → **accepted**，四点都写进了。
22. 入梦的整理被算成学习 → **accepted**（`apply.ts:114-119`）。
23. 「用上了」几乎每条都有 → **accepted**；只标新笔记的第一次。
24. 第 0 片不是最小 → **accepted**；从笔记和已有的改动记录读；账本和「之前和现在」移到第 1 片（账本后来整个不要了）。
25. 按架子的上限 → **accepted 大半**；取消所有按架子的条数和量，也取消「每周最多 2 条」；**rejected 一小点**：新表不在原来的房间里，套不上房间上限，所以保留一个单独的总量上限 `roomLessons`（一个数）。
26. 人格那一问不该问 → **accepted**；删除，页面直接陈述。
27. 第 1 问缺选项、「别发了」没有机制 → **accepted**；加「下次聊天时顺带提一句」并改为建议项；卡片上加「以后不用说」。
28. 「选个原因」是小表单 → **accepted 一半**：点一下就算数；**rejected 另一半**（原因全靠推断）：裁定 4 要求方向核对过，光点一下没有可核对的话，所以原因保留为可选的一个词，不点也行，只是这次不算有方向的证据。
