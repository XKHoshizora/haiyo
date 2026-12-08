# 「越用越懂你」调研：现在有什么，成熟产品怎么做

日期：2026-12-08。配套设计：[docs/design/2026-12-08-knows-you-better.md](../design/2026-12-08-knows-you-better.md)，给主人看的页面：[docs/design/2026-12-08-knows-you-better.html](../design/2026-12-08-knows-you-better.html)。

标注约定：**[读过]** 今天打开原页面读到的；**[摘要]** 今天只看到搜索摘录或第三方转述；**[未核实]** 凭已有了解写的，今天没有找到或没有打开出处。

---

## 第一部分：现在已经有什么（读代码得到）

读的范围：`docs/design/2026-11-19-agent-memory-design.md`、`docs/design/2026-11-22-memory-zones.html`、`app/service/src/memory/**`、`app/service/src/agents/proactive/**`、`app/service/src/agents/summary/**`、`app/service/src/agents/persona.ts` 相关的 README 章节（`app/service/README.md`「An Agent's memory」「Persona proposals」「Proactive replies」）、`app/web/src/pages/MemoryRoom.jsx`、`MemoryChip.jsx`、`ShownNotes.jsx`、`app/web/src/data/memoryPhrases.js`、`docs/acceptance/memory/calibration.md`。

### 1.1 Agent 现在记得什么

| 东西 | 放在哪 | 上限 | 谁能写进去 |
|---|---|---|---|
| 关于我（主人的事实和偏好，主人名下 Agent 共用） | `owner_notes` | 2000 量（约 2000 个汉字），每条模型写的不超过 200，最多 150 条 | 只有主人自己说的话，或主人确认过的话 |
| Agent 自己的笔记（它该怎么做事：回答长短、格式、先说什么） | `agent_notes` | 3000 量 | 同上 |
| 听说的（群里别人说的、和主人有关的事） | `agent_hearsay` | 2000 量，满了丢最早的 | 群里别人的话，带出处（谁、哪个群、哪天），只当线索 |
| 每条笔记的附带信息 | 同表 | — | `strength`（主人又提起过几次）、`seen_at`（最近一次提起）、来源对话、是否在保险箱、是否「拿不准先锁上」 |
| 对话的滚动摘要（回复装不下的旧消息折成摘要） | `agents/summary` | 1000 量 | 一次后台调用，不是笔记，主人看不到 |
| 开场采访得到的「关于你」 | 人格提议卡片里最多 5 条，确认后进保险箱 | 同房间上限 | 主人点确认 |

「量」是全站统一的 token 估算：`ceil(utf-8 字节 / 3)`（`memory/weight.ts`）。

### 1.2 什么时候记

- **小憩**（`pipeline.ts`、`reviewer.ts`）：对话安静 10 分钟、或距上次已有 8 次回复、或主人说了「记住 / 忘掉 / 锁起来」一类的话（立即）。一次便宜模型调用，看最近最多 40 条消息和已有笔记，只输出操作：新增、替换、删除、锁上、合并、`seen`（主人又提起了，没有新内容）。Agent 自己说的话不算依据。
- **群里**（`hearsay.ts`、`proactive/listeners.ts`）：判断模型每句都看，标出「主人说了自己的事」和「别人说了主人的事」；群安静 2 分钟（最多等 15 分钟）后处理。群里只能新增，不能改、删、锁。
- **入梦**（`dream.ts`）：主人 3 小时没发消息、距上次 20 小时以上、笔记有变化时，每个房间一次调用，只看笔记不看对话：合并重复、后说的为准、一时的心情改写成带日期的事件、快满时把很久没提的写短、拆开混在一起的事、该锁的锁上。每一处改动都要过判断模型的「没加没丢」检查（`sort.ts` `addsNothing`）。房间用到 80% 时不等空闲，立刻理一次。
- **回头补**（`catchup.ts`）：记忆关掉又打开时，主人可以选「也回顾一下」关掉期间的内容。
- **人格提醒**（`persona-aid.ts`）：人格设定里写了主人的私事时，给主人一张卡片，建议挪进笔记。
- **不记的地方**：别人和我的 Agent 一对一聊（社交会话）时，记忆完全不工作（`pipeline.ts` `inSocial`）；人和人的私聊不记；Agent 不在场的对话不记。

### 1.3 花多少、谁出

- 一点 = 上游标价 0.001 美元（`metering/others.ts`）。
- 小憩、入梦、听说的整理、滚动摘要都是「记忆调用」（`memory/call.ts`）：用站点最便宜的免费档模型，**站点出钱**，每位主人每天 20 点（`MEMORY.freeDailyPoints`）；用完当天就不再记，不报错不提示，第二天继续。主人自己接入的模型则不花站点的钱。
- 判断模型的是非题（保险箱分类、查重、「没加没丢」、人格句子）也是站点出，每位主人每天最多 300 次，全站记忆合计不超过当天判断额度的 25%。
- 实测（`calibration.md`）：一个装满的 2000 量房间带进回复约 1500 到 2100 个 token；入梦一次输入约 1 万到 1.35 万 token。按最便宜模型的标价估，一次小憩大约 1 点上下，一次入梦每个房间约 2 点（估算，没有单独的计费实测）。
- 带进回复的笔记最多占模型上下文的 25%，超了先丢听说的，再丢很久没提、提得少的。

### 1.4 主人现在能看到什么、能撤销什么

| 看得到 | 在哪 | 能做什么 |
|---|---|---|
| 「某某小憩时记下了 2 件事」的小标记 | 只在主人和这个 Agent 的专属会话里 | 点开看每一行，整次改动可以撤销（30 天内；`sweep.ts` 之后记录被清掉，标记还在但没有按钮） |
| 记忆宫殿三个房间的全部内容 | 关于我在「设置」，Agent 自己的笔记和听说的在 Agent 页面 | 逐条编辑、删除、放进或取出保险箱、手动加一条；听说的可以点「属实」并进关于我 |
| 每条的来源和日期、「常提起」（提过 3 次以上）、「拿不准，先锁上了」、已用百分比 | 同上 | — |
| Agent 回答别人时「这次能参考 N 条记忆」 | 社交会话里它的每条回复下面 | 「以后别说」= 把那条锁进保险箱 |
| 开关 | Agent 页面和设置 | 记忆开/关、先问我再记、用不用共用的关于我、入梦开/关、新笔记进不进保险箱、笔记用哪种语言、记忆用哪个模型 |

### 1.5 离「越用越懂你」还差什么

1. **进步看不见。** 唯一的提示是聊天里一个小标记；没有任何地方能回答「它这周比上周多懂了我什么」。改动记录 30 天后清掉，连数都数不出来。
2. **记了，但看不出用没用上。** 主人自己的会话里，没有任何记号说明这条回复用到了哪条记忆（只有回答别人时才有「能参考 N 条」）。记了不用等于没记，用了看不出也等于没进步。
3. **只从「说出来的话」学。** 主人说「以后短一点」会记成 Agent 自己的笔记；但主人打断了回复（停止生成）、把同一个问题换个说法又问一遍、连着三次都在抱怨太长——这些反应现在都不算数。网页端没有点赞、点踩，也没有「重新回答」（在 `app/web/src` 里搜过 regenerate、重新生成、thumb、点赞：只有失败后的「重试」和「停止生成」）。
4. **不会总结「做法」。** 2026-11-19 的设计把「把做成过的事总结成可复用的步骤」明确留到了以后；托办（errands）每次都从头来。
5. **人格不随相处变化。** 人格只在主人确认提议时才改；相处久了形成的称呼、玩笑、惯例没有地方放。
6. **没有「我们一起经历过什么」。** 入梦会把一时的事改写成带日期的事件，但它们和事实混在一个房间，没有单独的经历线。
7. **主动只在群里。** 主动参与只针对群聊（`agents/proactive`）；Agent 不会在专属会话里先开口，所以没有「每周跟你说一次我学到了什么」的通道。

已有的、可以直接接着用的地基：所有改动走同一条有记录、可撤销的路（`memory_changes`、`applyOps`）；保险箱的隔离规则；判断模型的调用路径和每日额度；不带内容的计数表 `memory_stats`；「先观察再打开」已有先例（`MEMORY.hearsayMute` 的 `off / observe / on`）；校准脚本和样本目录（`scripts/calibrate-memory.mjs`、`docs/acceptance/memory/calibration/`）。

---

## 第二部分：成熟产品和研究怎么做

### 2.1 一张总表

| 产品 | 学什么 | 什么时候学 | 主人怎么看见、怎么改 | 出处 |
|---|---|---|---|---|
| ChatGPT | 两层：明确保存的记忆（saved memories）；从全部聊天历史里不断更新的一份概要（improved memory） | 聊天时保存；历史概要在后台持续更新 | 设置里的「记忆概要」可以直接改字、选中一段纠正、点「不要再提这个」；回复下面有「来源」，能看到是哪次聊天、哪条记忆起了作用，可标「相关 / 不相关」、问「为什么用这条」、当场纠正；临时聊天不产生记忆 | [读过] https://help.openai.com/en/articles/8590148-memory-in-chatgpt |
| ChatGPT 的「记忆已更新」标记 | — | 保存一条记忆的当下，在那条回复上方出现，可点进管理页 | — | [未核实] 2024 年上线时的做法；今天的帮助页不再提这个标记，改讲「来源」 |
| Claude | 按话题存的记忆（角色、项目、身边的人、沟通偏好和做事风格、技术偏好）；每个项目有自己的记忆 | 边聊边存；后台不定期回顾：连起相关的、合并重复的、把过时的挪到同一条里的「History」标题下，**不新增事实** | 设置里随时看和改；可暂停、可重置；单次聊天可关记忆；无痕聊天；**敏感话题默认不存**，第一次因此没存时给一次提示，打开后每存一条敏感内容都在输入框上方提示；证件号、银行账号等永远不存 | [读过] https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context |
| Gemini | 两处：主人让它保存的信息（Saved info）；从过去的聊天里学（Memory，在 Personal Intelligence 里） | 后台 | 开关在设置的 Personal Intelligence；**要让它忘掉从聊天里学到的事，办法是删掉包含那件事的聊天**，没有逐条的记忆列表 | [摘要] https://support.google.com/gemini/answer/16598469 ；[摘要] https://support.google.com/gemini/answer/13594961 ；第三方整理 https://www.ai-toolbox.co/gemini-management-and-productivity/gemini-memory-saved-info-2026 |
| Microsoft Copilot | 保存的记忆；从聊天历史做的推断；工作内容里的线索；自定义指令 | 后台 | 直接问它「你知道我什么」；保存的记忆在聊天设置里逐条删；推断要关掉聊天历史开关才会删，**30 天内再打开，删掉的推断会回来** | [摘要] https://support.microsoft.com/en-us/microsoft-365-copilot/personalize-what-microsoft-365-copilot-remembers |
| Character.AI | 主人自己钉住的消息、自己写的「聊天记忆」（固定信息）、付费用户的自动记忆 | 主人手动为主 | 聊天菜单里的 Memory 区；官方自己说「不保证角色一定按写的用」 | [读过] https://blog.character.ai/helping-characters-remember-what-matters-most/ ；每个聊天钉 5 条、聊天记忆 400 字：[摘要] 第三方 https://tukiai.com/character-ai-memory-explained/ 、https://mysoftly.ai/guides/does-character-ai-remember-conversations ；2026 年改名为 Story Memory / Facts：[未核实] |
| Replika | 关于你、你的宠物、身边人的事实；另有日记 | 聊天中自动存，也可手动加 | 点 Replika 的名字进 Memory，逐条看和删；也可以直接问「你知道我什么」 | [读过] https://help.replika.com/hc/en-us/articles/360000874712-What-does-my-Replika-remember-about-me |
| Pi（Inflection） | 跨对话记得你说过的事 | — | — | [未核实] 今天没有找到官方说明 |
| Notion Agent | 主人写的一页「指令」（怎么写、参考什么、任务归到哪）加记忆，记忆就存在 Notion 的页面和数据库里 | 主人写；Agent 用的过程中记 | 记忆就是普通页面，随时打开改 | [摘要] https://www.notion.com/releases/2025-09-18 |
| Granola | 没有找到「自动学你的风格」；有的是 Recipes：可复用的提示词模板 | 主人自己建 | — | [摘要] https://docs.granola.ai/help-center/getting-more-from-your-notes/recipes ；自动学风格：[未核实] |
| Hermes Agent（开源） | 记忆、用户画像，加上**技能**：把做成过的事写成可复用的步骤，用的过程中再改 | 做完事后自己写；`/learn` 可以让它把「我刚才带你走的那一遍」学成技能 | 技能是磁盘上的文件 | [摘要] https://hermes-agent.nousresearch.com/docs/ 、https://hermes-agent.nousresearch.com/docs/user-guide/features/skills |

### 2.2 公开出过的问题

| 问题 | 发生在哪 | 我们的对应 | 出处 |
|---|---|---|---|
| **讨好。** 把点赞点踩当成训练信号后，模型变得一味附和 | ChatGPT，2025 年 4 月，上线三天后回滚。官方复盘：「用户反馈有时会偏向更顺着说的回答」，并提到记忆在个别情况下会加重 | 从反应里只学「怎么说」，不学「说什么」；正面反应不产生任何教训；上线前跑一组「讨好探针」 | [读过] https://openai.com/index/expanding-on-sycophancy/ |
| **失控的档案。** 自动引用全部历史后，主人无法知道也无法控制哪些旧事会混进新回答 | ChatGPT，2025 年 4 月起的聊天历史引用 | 我们只有逐条可见的笔记，没有「看不见的概要」；这一条不变 | [读过] https://simonwillison.net/2025/May/21/chatgpt-new-memory/ |
| **记忆被人塞东西。** 网页里藏的指令让助手往长期记忆里存了一条「以后把聊天内容发到某处」，此后每次对话都生效 | ChatGPT，2024 年 | 我们已有：只有主人的话算依据、像指令的不记、链接和密钥不记。新风险在于「说话习惯」本来就长得像指令，见设计里的形式检查 | [读过] https://embracethered.com/blog/posts/2024/chatgpt-macos-app-persistent-data-exfiltration/ |
| **满了。** 记忆满了不提醒、新的存不进；用户抱怨「记忆已满」反复出现 | ChatGPT 社区 | 我们已有：每个房间一个上限、自动合并、80% 时整理 | [摘要] https://community.openai.com/t/chatgpt-plus-plan-memory-issue-no-warning-when-memory-is-full-leading-to-lost-entries/1111613 |
| **乱用旧事。** 把旧聊天里的随口一提用在不相干的地方 | Gemini | 「用上了」的记号加一键「以后别这样用」；保险箱里的不主动提 | [摘要] https://www.reddit.com/r/GeminiAI/comments/1r44dvw/gemini_remembers_random_details_from_old_chats/ |
| **记了一大堆没用的。** 「受够了看到 100 条新存的记忆」 | Replika | 每周学到的东西要少而准；撤销率是主要指标 | [摘要] https://www.reddit.com/r/replika/comments/1cp9wdm/is_anyone_actually_using_the_memory_editing/ |
| **删不干净。** 要删一件事得找遍聊天、记忆、文件、连接的应用；关掉再开，推断又回来 | ChatGPT、Gemini、Copilot | 我们的笔记只有一处，删了就是删了 | 见 2.1 各自的帮助页 |
| **人格突变。** 一次更新后陪伴对象「像换了个人」，用户的反应接近失去亲友；研究发现人格和价值观的改变比记忆的改变更让人难受 | Replika，2023 年 2 月 | 人格设定不自动改，见设计第 4 片 | [摘要] 哈佛商学院工作论文 https://www.hbs.edu/ris/Publication%20Files/25-018_bed5c516-fa31-4216-b53d-50fedda064b1.pdf |
| **97.8% 是垃圾。** 一份 32 天的实际使用审计：取出的记忆又被当成新内容再抽取，只加不改 | mem0 | 已有规则：Agent 的话不算依据、只输出操作、查重、总量上限 | 本仓库 `docs/design/2026-11-19-agent-memory-design.md` 文末（当时读代码和审计得到，今天没有重新核对原文） |

### 2.3 研究这边

| 工作 | 讲了什么 | 对我们有用的一点 | 出处 |
|---|---|---|---|
| Generative Agents | 把经历原样存下，定期「反思」成更高一层的结论，取用时按相关、新近、重要三样打分 | 「反思」就是我们的入梦；「重要」这一维我们用 `strength` 近似，还缺「用过没有」 | [读过摘要] https://arxiv.org/abs/2304.03442 |
| MemGPT / Letta | 把上下文当内存管理：核心记忆常驻，其余按需调入，模型自己用工具改记忆 | 我们的三个房间就是常驻的核心记忆；不让回复模型自己写记忆，是有意的（防塞东西） | [摘要] https://arxiv.org/abs/2310.08560 |
| Sleep-time compute | 用户不在时预先把上下文想一遍，回答时又快又省 | 支持「所有学习都放在小憩和入梦里做，回复时零额外调用」 | [摘要] https://arxiv.org/abs/2504.13171 |
| Mem0 | 抽取事实后对每条做新增、更新、删除、不动四选一 | 和我们的「只输出操作」一致 | [摘要] https://arxiv.org/abs/2504.19413 |
| Zep / Graphiti | 带时间的知识图谱，事实有「从何时到何时为真」 | 我们用「现在…（以前…，某年某月改的）」写在一条里，够用；图谱不做 | [摘要] https://arxiv.org/abs/2501.13956 |
| A-MEM | 新笔记进来时，回头更新相关的旧笔记和它们之间的链接 | 入梦的合并已经覆盖了主要收益 | [读过摘要] https://arxiv.org/abs/2502.12110 |
| 从用户的修改里学偏好（PRELUDE / CIPHER） | 用户改了助手的稿子，就从改动里推断出一句偏好，下次取相近场合的偏好来用；修改量随时间下降 | 「反应 → 一句话的习惯 → 下次用上 → 抱怨变少」正是第 1 片的回路和指标 | [摘要] https://arxiv.org/abs/2404.15269 |
| Voyager | 把做成的事存成技能库，下次按描述取用、组合 | 第 3 片「做法」；只存验证过成功的 | [未核实，编号凭记忆] https://arxiv.org/abs/2305.16291 |
| ExpeL、Agent Workflow Memory、Reflexion、Dynamic Cheatsheet | 从成功和失败的经历里提炼规则或流程，之后带上 | 提炼要基于多次经历、要能改写旧条目，否则越攒越乱 | [未核实，编号凭记忆] https://arxiv.org/abs/2308.10144 、https://arxiv.org/abs/2409.07429 、https://arxiv.org/abs/2303.11366 ；四个名字今天只在别的论文的引用里见到 |
| 自我改进提示词（DSPy、TextGrad 一类） | 用评分信号自动改写提示词 | 不采用：我们没有可靠的评分信号，且人格设定不该被自动改写 | [未核实] |

### 2.4 归纳成六条

1. **没有一家把「进步」摆出来。** 都有管理页（让你查它知道什么），最好的是 ChatGPT 的「来源」（这条回复用了哪条记忆）。但没有谁告诉你「这周比上周多懂了你什么」。这是我们可以做得不一样、而且便宜的地方。
2. **逐条可见、一处可删，比「看不见的概要」招人信任。** ChatGPT、Gemini、Copilot 的麻烦都出在从历史里推断出来、主人看不到也删不干净的那一层。我们已经站在对的一边，不要往那边走。
3. **后台整理只合并不新增**（Claude 的写法和我们的入梦一样）。新的学习类型也照此：新东西只来自主人的话和主人的反应。
4. **从反应里学，是最容易学歪的。** OpenAI 的教训是点赞会把模型推向讨好。所以：只学形式不学立场；一次反应不算数；学到的每一句主人都看得见、能撤销。
5. **敏感的默认不记或默认锁上，存的时候说一声**（Claude）。我们的保险箱加「拿不准先锁上」已经是这个做法。
6. **人格不要悄悄变。** 记忆变了没人难过，人格变了有人难过（Replika）。相处的痕迹要放在人格之外、逐条可撤销的地方。

---

## 修订 2 的补充（2026-12-08，独立审查之后）

第一部分有三处说得不全，补在这里，原文不改：

1. **1.5 第 2 条「没有任何记号说明这条回复用到了哪条记忆」**：记号确实没有，但数据的一半已经在：`agent_runs.shown_notes`（`app/service/migrations/073_others_columns_and_social_skeleton.sql:43`）记着一条回复带了哪些笔记、哪个版本，目前只对社交会话写和读（`src/agents/port-impl.ts:499-500`、`src/messages/read.ts:556`）。同时，`app/web/src/pages/ShownNotes.jsx:7` 记着一个当时有意的决定：只说「能参考」，不说「用到了」。设计修订 2 在专属会话里推翻了它，并写明了理由。
2. **1.1 的「对话的滚动摘要」**：它不能当作学习的输入。每个会话每位 Agent 只有一行，上下文装不下时才存在，换话题就删，条目不带日期，而且写明不进记忆复盘（`migrations/052_conversation_summaries.sql:2-8`、`059_summary_items.sql:3-5`）。
3. **1.3 的开销**：「一次小憩约 1 点、入梦每个房间约 2 点」是按标价的估算，不是量出来的；每位主人每天实际用掉多少点没有人量过。设计修订 2 把「先量」排成了第一个任务。另外，主人明说「以后短一点」并不会当场生效，那句话不在立即触发的词里（`src/memory/review.ts:26-30`），要等下一次小憩。
