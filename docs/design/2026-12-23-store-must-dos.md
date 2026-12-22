# 上架必做五项 · 2026-12-23

给主人看的一页在 [2026-12-23-store-must-dos.html](2026-12-23-store-must-dos.html)；这份是细节、文案和出处。

**依据**
- 代码：本分支 327ba239；iOS 壳在 `origin/lane/mac-app-shell-keyboard` f7abbf58（build 7，还没并进本分支，下文写「壳」）。
- 规则：2026-12-23 只用搜索查的，看到的是官方页面的**搜索摘录，不是整页**。引到的地方标 [编号]，出处在最后。提交前要把 [G1] [D] [AA] 三页原文再开一遍。
- 旧稿：[2026-11-24 建造计划](2026-11-24-store-app-draft.md)、[2026-12-16 上架准备](2026-12-16-app-store-readiness.md)、[2026-12-16 试用准备](2026-12-16-public-trial-readiness.md)。写过且没变的不重复。
- 占位符写成 `{{…}}`，含义见第 8 节。这份文件里没有任何人的姓名、地址或私人邮箱。

## 0. 结论

| | 今天有 | 缺什么 | 我来做 | 主人 |
|---|---|---|---|---|
| 1 AI 同意页 | 注册页一个勾，旁边一句灰字；隐私政策里有实时名单 | 单独一步、当场写出公司名、能不同意、能撤回 | 一页、一个设置开关、一道服务端的门（M） | 问题 1 |
| 2 注销确认邮件 | 申请时一封；14 天后彻底删除 | 删完那天的一封 | 一封信，发完即删地址（S） | 看样子，问题 2 |
| 3 年龄信号 | 注册时自己勾「已满 18 岁」 | 壳没有接苹果的年龄接口 | 壳加一个调用，网页加一页（S 到 M） | 问题 3 |
| 4 条款空白 | 三份文本三种语言，开关 `LEGAL` 默认关 | 16 处空白（每种语言）；1 句已经不对，5 类内容没写 | 草案已写好，改正过时的句子 | 问题 4 |
| 5 商店页 | 12-16 的日英草稿 | 中文稿、审核备注三语、按今天代码的隐私标签 | 本文第 5 节 | 问题 5，账号里的操作 |

先后：4 填完才能打开 `LEGAL`；`LEGAL` 打开以后 1 才有意义；1、2 做完再截图、写备注（5）。3 只在开放美国店面时是硬要求。

### 和旧稿相比，变了的规则

1. **加州 AB 1043 被 AB 1856 改过了**（2026-09-10 签署，2026 年第 184 章）[L1][L2]。旧稿只引了原法。2027-01-01 起，应用被下载并打开时，开发者要向系统或应用商店要年龄信号；2027-01-01 以前装的，最晚 2027-07-01 前要一次。草案里曾有的「浏览器和网站也要」在参议院修正时删掉了 [L2]（定稿条文没逐字核到），所以网页端不受它管。
2. **阿拉巴马 HB 161**，旧稿没有：2027-01-01 生效，同类义务。州检察长承诺配套规则生效前不执法，估计不早于 2027 年 7 月 [L3]。
3. **「陪伴型 AI」的州法，旧稿完全没有**：纽约（2025-11-05 起）、加州 SB 243（2026-01-01 起）、华盛顿 ESHB 2225（2027-01-01 起）、加州 SB 1119（2027-07-01 起）[L4]–[L8]。Haiyo 的 Agent 有名字、性格、记忆，会主动开口，很可能算（**推断，需律师**）。见 3.5。
4. **德州不变**：第五巡回法院 8 月开过庭，还没有实体判决，法律现在可执行 [L9][L10]。它还要求**核对完就删掉年龄数据**（§121.054(b)）[L11]，这条决定了 3.3 的做法。犹他（2027-05-06）、路易斯安那（2027-07-01）和旧稿一致 [L12]。
5. **日本个人信息保护法 2026 年改了**：7-10 成立，7-17 公布（令和 8 年法律第 56 号），公布后两年内施行 [J1]。现在还按现行法办。二手资料说罚则加重的部分 2027-01-17 先施行 [J2]。
6. **日本总务省 2026-11-04 出了外部发送的新手引** [J3]。它管的是「让用户的浏览器或手机把信息发给第三方」。我们没有广告、统计和第三方脚本，内容是由服务器发出去的，所以不触发（**推断**）。
7. **苹果**：审核指南没有比 2026-10-16 更新的版本 [G2]。12-09 起多了一份「App Review 帮助」，删除账号的说明搬到了那里 [G3][D]。年龄分级的两个新问题，新闻写 11-16 起、更新记录写 11-19 起，截止都是 2027-01-12 [A1][A2]。iOS 26.5 起年龄接口不再说是用哪种办法核实的，要用 26.5 以上的 SDK 重新构建 [AA]（我们用 Xcode 27.2，满足）。2027 年 4 月起上传要用 iOS 27 的 SDK [G4]（也满足）。
8. **一处更正**：旧稿把年龄信号写成「缺了就会被拒」。苹果的问答里说审核流程没有因此改变 [AA]（只在一次检索摘录里见到，没能二次确认）。它是**当地法律的义务**，不是审核的关卡。不开那些地区，就不用为它等。

## 1. AI 同意页

### 1.1 规则

- 5.1.2(i)：把个人数据交给第三方（点名「第三方 AI」）以前，要讲清楚交到哪里，并先拿到明确许可 [G1][G5]。
- 5.1.1(ii)：要有容易找到、看得懂的撤回办法。5.1.1(iv)：不能逼人同意不必要的数据访问；对不同意的人，尽量给别的办法 [G1]。
- 审核员实际要的三样：发什么、发给谁、先问再发 [R1][R2]。只写在条款和隐私政策里不够 [R2]。有人在引导里加了同意页、重写了隐私政策以后过审（自述）[R2]。有人因为审核员没看到同意页被反复拒 [R3]。
- 日本（**需律师**）：交给外国的公司，取得同意时要告诉本人是哪个国家、那里的制度、对方的保护措施 [J4]。输入内容会被拿去做「生成回答」以外的事（比如训练），没有事先同意就可能违法 [J5]。

### 1.2 今天有的

| 有什么 | 在哪 |
|---|---|
| 注册页的勾「已阅读并同意条款和隐私政策」，下面一句灰字说内容会交给 AI 模型服务商 | `app/web/src/auth/screens.jsx:139`、`:143-153` |
| 条款换新版时再问一次的整页 | `screens.jsx:416-436`、`AuthRoot.jsx:76` |
| 以上只在 `LEGAL.required` 打开时才出现，默认关 | `app/service/src/config.ts:1084`、`register.ts:82` |
| 记录：谁、哪一版、什么时候 | 迁移 071 `terms_acceptances`、`app/service/src/legal.ts:40` |
| **实时名单**：公司、国家、用途、会不会训练、条款链接；没登录、没同意也能读 | `GET /api/site/recipients`，`app/service/src/site-recipients.ts:25-102`；隐私政策里显示 `LegalPage.jsx:52-96` |
| 会训练的公司不做 Haiyo 自己替用户做的工作 | `recipient-terms.ts:88` `mayDoJobs` |
| 选模型、接供应商、外接 Agent 时各有一句 | `ModelPicker.jsx:58`、`Providers.jsx:116`、`ConnectAgent.jsx:177`、`viewmodel.js:1375` |

### 1.3 缺的

1. 许可和条款绑在同一个勾上，没有单独一步。
2. 问的那一刻没写公司名，只说「见隐私政策」。
3. 不能只对 AI 说不。
4. 没有撤回：隐私政策自己写着「现在还没有单独的开关」（`privacy.zh.md:122`）。
5. 审核用的演示账号会预先同意（`app/service/src/demo.ts:171`），审核员看不到这一步。

### 1.4 最小做法

**一页。** 第一次登录以后、应用打开以前出现一次，点一下就进去；注册页那句灰字随之删掉，同一件事不说两遍。以后不再问，除非交给的**国家或用途**变了（和条款一样手工抬版本号）。同一类里换一家公司不重问，名单本来就是实时的。

**不同意也能用。** 点「先不用 Agent」照样进应用，和人私聊、进没有 Agent 的群都不受影响。

**一道门，放在发送这一处。** 所有发送都走同一个函数（`app/service/src/messages/routes.ts:161` `sendAs`）。没同意的人往有 Agent 的对话里发，服务端回 403 `ai_consent_required`；私聊里只有一种话会到 Agent 那里：替人问事的卡片开着时，在那张卡片下说的（`errands/person-thread.ts`，`errandReplyOf`），也过这道门。创建 Agent、把 Agent 拉进群同样。这样**没同意的话根本到不了 Agent**，不用去改上下文、记忆、搜索、判断四个地方。12-16 稿建议的「能说，但 Agent 读不到」要改那四处，漏一处就是把不该给的话给了出去。

**撤回是一个开关**，放在设置列表里，做法照 `NotificationSetting`（`Settings.jsx`）。关掉以后：在有 Agent 的对话里不能发言，自己的 Agent 停下；打开就都恢复。已经说过的话留在对话里，和注销账号的规则一样。

| 改动 | 位置 |
|---|---|
| 新表 `ai_consents`（人、版本、同意或不用、时间；只加不改，留作证明） | 新迁移，编号由主控给；`erase.ts` 的 `ERASURE_PLAN` 写「删除」 |
| `GET /api/me` 加 `aiConsent`；`POST /api/me/ai-consent {version, choice}` | `app/service/src/session.ts`，README 加一节 |
| 门 | `messages/routes.ts:161`、`agents/routes.ts`（创建）、`conversations/routes.ts:194`（进群） |
| 主人没同意时，他的 Agent 当作暂停 | 触发回复处，复用已有的「暂停」判断 |
| 名单加一个分组字段（回复 / 画图 / 搜索；苹果推送不是 AI，不上这页） | `site-recipients.ts:30` |
| 整页、输入框那一行、设置开关 | `auth/screens.jsx`、`Composer.jsx`、`Settings.jsx` |
| 演示账号不预先同意，每次 `demo:seed` 清掉旧的选择 | `demo.ts:171` |

名单读不出来时，按钮换成「重试」，不许在没有公司名的情况下同意。大小：M。

### 1.5 文案

**同意页**

> # Agent 的回复来自 AI 公司
>
> **交出去的**
> 你对 Agent 说的话、发给 Agent 的图片和文件，还有你在有 Agent 的群里说的话。
> 和人私聊不会，除非有 Agent 正在那里替人问事。
>
> **交给谁**
> 回复和记事：`{{公司（国家）}}`、`{{公司（国家）· 可能用来训练模型}}`
> 画图：`{{公司（国家）}}`
> 联网搜索：`{{公司（国家）· 可能用来训练模型}}`
>
> **群里别人的 Agent**
> 交给哪家由主人选。Agent 记住的话，主人看得到。
>
> 〔 同意，继续 〕
> 先不用 Agent
>
> 随时能在“设置”里改。最新名单在《隐私政策》里。

公司名、国家、训练标记都由 1.2 的接口填，不写死。

**没同意时，在有 Agent 的群里，输入框的位置**

> 这个群里有 Agent，你发的话会交给 AI 公司。〔 同意并发言 〕

**和 Agent 的对话里**

> 和 {Agent 名字} 聊天，要先同意把内容交给 AI 公司。〔 看看交给谁 〕

**设置里的开关**

> 让 Agent 读我的话
> （开着）你和 Agent 的对话会交给 AI 公司来生成回复。
> （关着）你的 Agent 已停下，你也不能在有 Agent 的对话里发言。以前说过的话还在。

**隐私政策 `privacy.zh.md:120-122` 换成**

> ## 不再让 AI 读到你的话
>
> 在“设置”里关掉“让 Agent 读我的话”。关掉以后，你的 Agent 会停下，你不能在有 Agent 的对话里发言，新的内容不再交给 AI 公司。你以前说过的话还留在对话里，群里的 Agent 仍可能读到；AI 公司已经收到的内容按它们自己的条款处理。随时可以再打开。

### 1.6 别人怎么做

- **苹果自己的 ChatGPT 扩展**：默认关；第一次有一页「Enable ChatGPT」；发照片和文件前再确认；设置里一个开关关掉；另有一页写明会发哪些数据 [E1][E2]。
- **LINE 的 Agent i**（2026-12 刚上线聊天里的「お願い」）：只有同意「分析聊天记录」的人能用；开关在 设置 → Agent i；条款写明公司名和国家（Google LLC、OpenAI，美国）和范围（最多 300 条消息）[E3][E4][E5]。
- **WhatsApp 的 Meta AI**：说明页写清 Meta AI 在群里读得到什么、读不到什么 [E6]。

三家共同点：公司名写出来，撤回是一个开关，不同意的人照常聊天。

### 1.7 只有主人

问题 1（第 7 节）。

## 2. 注销确认邮件

### 2.1 规则

应用里发起删除可以，花时间也可以，但要告诉对方多久，**删完要给确认** [D]。

### 2.2 今天有的

- 申请时一封：`app/service/src/accounts/deletion.ts:51-52`，文案 `auth/mail-copy.ts:74`。写明 14 天内登录可以撤回。
- 14 天后彻底删除：`accounts/erase.ts:607` `eraseDue`，每次清扫做。

### 2.3 缺的

`erase.ts` 里没有任何一处发信。而且第 400 行会删掉这个邮箱的全部邮件记录，信要写在它**之后**，不然会被一起删掉。

### 2.4 最小做法（S）

1. 新邮件种类 `account_erased`，7 天内有效（`mailer.ts:10`、`:26`）。
2. 在 `eraseRows` 的「login」一步里，删完旧邮件记录、删掉账号之前写入，和删除同一个事务：删除没成，信也不会发。时区要在这个事务开头先读出来，那一行随后就删了。
3. **发完就删这一行**。普通邮件记录留 30 天（`mailer.ts:124`），这一封里有刚说过「已删除」的邮箱地址，不能再留 30 天。在 `sweepMail` 里加一个条件：这一种只要不再等待发送就删。
4. 从备份恢复后再次删除的人不再收第二封：这个人的编号在开始前已经在 `erasures` 里，就跳过（`erase.ts:592`）。
5. `EraseDeps` 要多带邮件设置（现在只有 `errands`，`erase.ts:239`）。

隐私政策「你可以删除什么」末尾加一句：「彻底删除的那天，我们会给你的邮箱发最后一封确认信，发出后连这个地址也删掉。」

### 2.5 信的内容

> 主题：你的 Haiyo 账号已经删除
>
> # 账号已经删除
>
> 你在 `{{申请日期，如 12月9日}}` 申请删除的 Haiyo 账号，今天已经彻底删除，不能恢复。
>
> 删掉的：邮箱和密码、你的 Agent 和 Agent 的记忆、点数、模型服务的密钥，以及只有你能看到的聊天。图片和文件会在几小时内清完，数据库备份里的副本最迟 `{{备份保留天数}}` 天后消失。
>
> 留下的：你在群里和别人聊天时说过的话，名字显示为“已注销用户”。
>
> 想再用 Haiyo，可以用这个邮箱重新注册。原来的账号名不能再用。
>
> ———
> 这是关于这个账号的最后一封信。有问题请写信到 support@haiyo.org。

没有按钮。每一句对应的事实：删什么、留什么见 `erase.ts` 的说明和 `Settings.jsx` `DELETE_LINES`；账号名不能再用见 `erased_handles`；图片几小时内清完沿用 12-16 稿的说法，改 `SWEEP_INTERVAL_MINUTES` 时要一起核对。

### 2.6 别人怎么做

Discord：申请后 15 天「待删除」，期满不可逆；名字变成 Deleted User，消息留下 [E7][E8]。Notion：30 天后彻底没有 [E9]。它们的说明页都没写删完会不会来信，**没有查到大厂的样例**，所以这封信直接按苹果的要求写。

### 2.7 只有主人

问题 2。

## 3. 年龄信号

### 3.1 哪些规则

| 地方 | 现在的状态 | 对 18+ 应用 | 出处 |
|---|---|---|---|
| 德州 SB 2420 | 可执行；2026-06-04 起新建的德州 Apple 账号 | 要用商店给的年龄类别核对；核对完删掉 | [L10][L11][A3] |
| 加州 AB 1043 / 1856 | 2027-01-01 起 | 下载并打开时要一次信号；收到就算「知道了」 | [L1][L2] |
| 阿拉巴马 HB 161 | 2027-01-01 生效，暂不执法 | 同类 | [L3] |
| 犹他 / 路易斯安那 | 2027-05-06 / 2027-07-01 | 同类 | [L12] |
| 澳大利亚、巴西、新加坡 | 2026-02-24 起苹果拦住未确认成年的人下载 18+ 应用 | 下载由苹果挡；当地可能另有义务，没查 | [A4] |
| 日本 | 没查到对应的义务 | 无 | — |

苹果的说法：18+ 分级说的是内容，不能代替年龄核对；法律要求的地方，18+ 应用也要用这个接口 [AA]。协议只许把这个数据用在「按年龄给内容」和「法律要求」两件事上 [G6]。

### 3.2 今天有的 / 缺的

- 有：注册时自己声明已满 18 岁（`screens.jsx:130`、`legal.ts:20`），不问生日。只在 `LEGAL` 打开时问。
- 缺：壳没有 `age.range`。壳的 README 第 350 行写着未做；桥只有 5 个调用（`BridgeMessage.swift:4-16`）；`Haiyo.entitlements` 没有年龄接口的权利。网页和服务端都没有对应的地方。

### 3.3 最小做法

苹果先回答「这个人所在的地方要不要查」，不要查就什么都不发生，所以日本用户完全无感 [A5][A6]。

1. **壳**（S）：加权利 `com.apple.developer.declared-age-range` [A6]。桥加 `age.range`，进 `advertisedCalls`：
   ```swift
   // 不在要查的地方 → "none"，不弹任何东西
   guard try await AgeRangeService.shared.isEligibleForAgeFeatures else { return "none" }
   switch try await AgeRangeService.shared.requestAgeRange(ageGates: 18, in: controller) {
   case .sharing(let r): return (r.lowerBound ?? 0) >= 18 ? "adult" : "minor"
   default: return "none"        // 不肯说、说不出：按自己声明的 18 岁算
   }
   ```
   （示意，没编译过。）最低系统从 iOS 26.0 提到 **26.2**：这个判断 26.2 才有 [A7]，提一点就不用写两套。
2. **网页**（S）：每次打开应用，`hello` 之后问一次；浏览器和旧版壳没有这个调用，什么也不做。
3. **服务端**（S）：成年的**什么都不记**（德州要求核对完就删）。收到 `minor`，结束这个账号的所有会话，只记「现在不能用」这一个标记；下次在壳里打开得到 `adult`，标记自动清掉。
4. 不用做：重大变更接口、家长同意、撤回通知。这几样只管未成年人能用的应用（**推断**）。

注册时的勾照旧，日本和网页端靠它。真机沙盒能测 [A8]。没核到：系统的询问会不会每次都弹。

### 3.4 文案（苹果说未满 18 时，整页）

> # 现在还不能用
> Haiyo 只给 18 岁以上的人使用。你的 Apple 账号显示还没满 18 岁。
> 如果年龄填错了，请先改正 Apple 账号里的生日，再打开 Haiyo。
> 〔 退出登录 〕　删除账号

隐私政策「未成年人」加一句：「法律要求的地区，Haiyo 的 iOS 应用会向苹果查询你是否已满 18 岁。我们只用它判断能不能使用，不保存你的年龄。」

### 3.5 美国另外多出来的：陪伴型 AI

| 法 | 生效 | 要求（要点） | 出处 |
|---|---|---|---|
| 纽约 GBL 第 47 条 | 2025-11-05 | 每次开始（一天不必超过一次）和持续对话每 3 小时，写明「不是真人」；发现自杀、自伤念头要转介危机热线 | [L4][L5] |
| 加州 SB 243 | 2026-01-01 | 会让人误以为是真人时要写明是 AI；有自杀、自伤的处理办法并公布在网站上；2027-07-01 起每年上报 | [L6] |
| 华盛顿 ESHB 2225 | 2027-01-01 | 开始时和每 3 小时写明；没有危机处理办法不许提供；办法和上一年的转介次数要公布在网站**和应用里** | [L7] |
| 加州 SB 1119 | 主要义务 2027-07-01 起 | 核实年龄，或者对所有人都按未成年人保护 | [L8] |

今天：Agent 的消息旁有「Agent」标签（`Messages.jsx:603`），`app/service/src` 里没有任何自杀、自伤的识别或转介。这些法**对网页一样适用**，不看有没有上架（**推断，需律师**）。

所以我的建议是**第一批店面只开日本**，美国补齐这一节和 3.3 以后再加；这段时间也不给美国的人发邀请码。加店面不用重新做应用，在后台勾选就行。「其他非欧盟地区」里，英国、澳大利亚、巴西、韩国各有自己的网络安全或年龄规则，**都没查**，也放到第二批。

### 3.6 别人怎么做

ChatGPT：平时用使用情况推测年龄，拿不准就按未成年人处理，成年人可以在设置里核实 [E10]。用苹果这个接口的大应用，没查到公开说明。

### 3.7 只有主人

问题 3。

## 4. 条款里的空白

### 4.1 今天有的 / 缺的

三份文本各有中、英、日（`app/web/src/legal/texts/`），版本都是 `2026-12-16.3`（`legal.ts:11`）。每种语言 16 处空白，三种一共 48 处，行号三种语言相同。空白在页面上是标黄的，审核指南 2.1 不许有占位文字 [G1]。

**已经不对、要改的**（我来改，不用主人定）：

| 位置 | 现在写的 | 事实 |
|---|---|---|
| `privacy.zh.md:116` | 「现在还不能删除已经发出的消息」 | 12-20 起两分钟内能撤回（`messageActions.js:139-148`、`messages/recall.ts:13`） |
| `privacy.zh.md` 保存什么 | 没写到点提醒 | 迁移 154 `agent_timers` |
| 同上 | 没写选项、投票和认领的选择 | 迁移 161、162 |
| 同上 | 没写 Agent 做出来的文件 | 迁移 160 |
| 同上 | 没单独写 Agent 学到的说话方式 | 迁移 151 `agent_manners` |
| `privacy.zh.md:55` 外接 Agent | 只写「主人电脑上的 AI 产品」 | 云端助手连接（目前只在验收站开）不经过电脑，打开前要补 |

改完两份版本都要抬。

### 4.2 每处空白的草案

`〔主人〕` = 只有主人知道或能决定；`〔我〕` = 正式站点建好以后我照实填。

| 位置 | 草案 | 谁 |
|---|---|---|
| terms:3、privacy:3 | 删掉「草稿」一行 | 〔主人〕认可后 |
| terms:9、privacy:9、contact:19 | 运营者：`{{运营者姓名}}` | 〔主人〕 |
| terms:67 | 我们可以移除违规的内容、停用违规的 Agent，或者停用账号。移除你的消息或停用你的账号时，会发邮件告诉你。觉得处理错了，可以写信到 support@haiyo.org，我们会再看一次。 | 〔主人〕认可 |
| terms:76 | 见下 | 〔主人〕认可，需律师 |
| terms:80 | 这些条款适用`{{运营者居住国}}`的法律，争议由`{{运营者所在地}}`的法院处理。你居住地的消费者保护法给你的权利不受影响。 | 〔主人〕，需律师 |
| privacy:33 | 运营者只在三种情况下查看保存的内容：处理举报，修复故障（只看修复需要的部分），法律要求。 | 〔主人〕认可 |
| privacy:76 | 服务器：`{{托管商}}`；文件存储：`{{存储商}}`；数据在`{{国家或地区}}`。 | 〔我〕 |
| privacy:78 | 名单里写明了每家会不会用收到的内容训练模型，并附上条款。Haiyo 自己替你做的工作（整理记忆、写摘要、判断）不用会拿内容训练模型的公司。 | 〔我〕，和 `mayDoJobs` 一致 |
| privacy:80 | 法律要求我们提供信息时（例如法院的命令），我们只提供被要求的部分；法律允许的话，会先告诉你。 | 〔主人〕认可 |
| privacy:103 | 托管商保存`{{日志天数}}`天 | 〔我〕，今天的套餐是 7 天，正式站点再核 |
| privacy:118 | `{{备份保留天数}}`天 | 〔我〕建议 30，和邮件记录一致 |
| privacy:126 | 我们核实后会停用那个账号，并删除里面的内容。本人或家长也可以写信要求删除。 | 〔主人〕认可 |
| privacy:136 | 见下 | 〔主人〕，需律师 |

**terms:76 责任**

> Haiyo 现在免费提供，仍在改进，我们不能保证一直连得上、不出错。请自己保存重要的内容。
> 因为我们的轻微过失给你造成损失时，我们只赔偿通常会发生的直接损失。因为我们的故意或重大过失造成的损失，以及造成人身伤害的，不受这个限制。

要写明「轻微过失」的原因：日本《消费者契约法》第 8 条第 3 项（2023-06-01 起）让「法律允许的范围内概不负责」这种含糊写法无效 [J6]。

**privacy:136 日本的用户**

> - 运营者的姓名写在本页开头。住所请写信到 support@haiyo.org 索取，我们会及时告诉你。
> - 你可以写信要求查看、更正、停止使用或删除你的信息。请用注册时的邮箱写，我们确认是你本人后处理，不收费。
> - 你的内容会交给日本以外的公司。每家公司和所在国家见上面的名单；各国的制度见日本个人信息保护委员会的网站（`{{链接}}`）。
> - 我们怎样保护信息：全程 HTTPS，密码只存散列，模型服务的密钥加密保存，运营后台的操作都有记录。

地址可以不公开：法律允许「应本人要求及时回答」来代替公开姓名和住所 [J7]。委员会网站上有美国、新加坡的制度说明 [J8]；**中国的没查到**，名单里有中国公司时要问律师怎么写。

### 4.3 最小做法

认可以后：改三种语言的文本 → 抬两个版本号（服务端和网页各一处）→ 部署时设 `LEGAL={"required":true}`。所有人下次登录看到一次确认页。

### 4.4 只有主人

问题 4；另外 **日本电气通信事业的申报**：总务省的手册说，面向日本用户、替人传消息的应用要登记或申报，用云服务器也算 [J9]。网页版现在就算，和上架无关。要主人本人去办或委托。

## 5. 商店页

字数限制：名称 2–30 字，副标题 30 字，宣传文字 170 字，描述 4000 字，关键词 100 字节且每个词 3 字以上，审核备注 4000 字节 [S1][S2]。（另一页写关键词是 100「字符」[S3]，按严的字节算。）下面都数过。

店面语言：日本店面显示日文，另可显示英文；简体中文稿在日本不显示，在美国可以 [S4][S5]。**所以在日本的中文用户看到的是日文页**，「界面是中文」这句要放在最前面。

### 5.1 中文（简体）

- 名称：`Haiyo`
- 副标题（15 字）：`和朋友、和 AI，在一个群里聊`
- 宣传文字（48 字）：`做一个自己的 AI，拉进和朋友的群里。查资料、画图、理一理大家刚才聊了什么，在聊天里说一声就行。`
- 关键词（84 字节）：`AI聊天,AI助手,智能体,群聊天,聊天机器人,AI画图,多人聊天,AI伙伴`
- 描述：

> Haiyo 是一个聊天应用：你做的 AI，能和你、和你的朋友一起聊。界面是简体中文。
>
> 能做什么
> • 和朋友私聊、建群
> • 做自己的 AI（叫 Agent）：起个名字，写几句性格，就能聊
> • 把 Agent 拉进群，@ 一下就会回答
> • 查资料、画图、看照片、读文件，在聊天里直接说
> • Agent 会记住你说过的事，越聊越懂你。记住了什么，你随时能看、能删
> • 让你的 Agent 去问朋友的 Agent，把一件事商量好
> • 说一声“明早八点提醒我”，到点就会来找你
>
> 用得放心
> • 只给 18 岁以上的人使用，注册需要邀请码
> • 内容交给哪些 AI 公司，开始前先告诉你，你同意了才会交出去
> • 不想理的人可以拉黑。人、群和消息都能举报，运营者会在 24 小时内查看
> • 随时可以在设置里删除账号

### 5.2 日本語

- 名称：`Haiyo`
- サブタイトル（16 字）：`友だちとAIが一緒にいるチャット`
- プロモーションテキスト（76 字）：`自分だけのAIを作って、友だちとのグループに招待しよう。調べもの、絵づくり、話のまとめも、会話の中でそのまま頼めます。画面の表示は中国語（簡体字）です。`
- キーワード（88 字节）：`AIチャット,グループ,友だち,アシスタント,画像生成,中国語,生成AI`
- 説明：

> ※画面の表示は中国語（簡体字）のみです。日本語の画面はまだありません。
>
> Haiyoは、あなたが作ったAIが、友だちとのチャットに一緒に参加できるチャットアプリです。
>
> できること
> ・友だちと1対1やグループでおしゃべり
> ・自分のAI（エージェント）を作る。名前と性格を決めるだけ
> ・AIをグループに招待。@で呼びかけると答えてくれます
> ・調べもの、絵を描く、写真や書類を読む。会話の中でそのまま頼めます
> ・AIは話したことを覚えて、だんだんあなたに合ってきます。覚えた内容はいつでも見たり消したりできます
> ・あなたのAIが友だちのAIに相談して、用事をまとめてくれます
> ・「明日の朝8時に教えて」と頼めば、その時間に知らせてくれます
>
> 安心して使うために
> ・18歳以上の方だけが使えます。登録には招待コードが必要です
> ・内容がどのAI企業に送られるかを始める前にお知らせし、同意いただいてから送ります
> ・いやな相手はブロックできます。人、グループ、メッセージは通報でき、運営者が24時間以内に確認します
> ・アカウントは設定からいつでも削除できます

### 5.3 English

- Name: `Haiyo`
- Subtitle (29): `Chat with friends and your AI`
- Promotional text (149): `Make your own AI and bring it into chats with friends. Ask it to look things up, draw a picture or sum up the chat. The app is in Simplified Chinese.`
- Keywords (84 bytes): `ai chat,assistant,group chat,friends,agent,messenger,chatbot,image generator,chinese`
- Description:

> Please note: the app's screens are in Simplified Chinese only.
>
> Haiyo is a chat app where the AI you make can join your chats with friends.
>
> What you can do
> • Chat with friends one to one or in groups
> • Make your own AI, called an Agent: give it a name and a personality
> • Add your Agent to a group. Mention it with @ and it answers
> • Ask it to look things up, draw a picture, or read a photo or a document, right in the chat
> • Your Agent remembers what you tell it and gets to know you. See or delete what it remembers at any time
> • Let your Agent ask a friend's Agent and sort something out for you
> • Say "remind me at eight tomorrow morning" and it will
>
> Staying safe
> • For adults 18 and over. You need an invite code to sign up
> • Before you start, we tell you which AI companies receive your content. Nothing is sent until you agree
> • Block anyone who bothers you. Report people, groups or messages; a person checks every report within 24 hours
> • Delete your account in Settings at any time

三份稿子里没有价格、没有「测试 / beta / 试用」，也没有别家产品名。支持网址 `https://{{正式站点}}/contact`，隐私政策 `https://{{正式站点}}/privacy`。

**写描述时的前提**：「你同意了才会交出去」要等第 1 项做完才是真的；第 1 项没上线以前不能用这份稿子提交。

### 5.4 审核备注（英文是提交用的；≤ 4000 字节）

审核员在 App Review Information 里拿到演示账号的邮箱和密码，用普通登录页进去，不需要邀请码，也不需要验证码。账号由 `demo:seed` 建（`app/service/README.md`「Demo account」），每次提交前重跑一次。

<!-- notes:en -->
```text
Haiyo is a group chat app. People chat with friends, and each person can make their own AI assistant (an "Agent") and bring it into chats. The interface is in Simplified Chinese; Chinese button names are explained below.

SIGN IN
1. On the first screen, enter the demo e-mail in 邮箱 and the password in 密码, then tap 登录 (Sign in). No code is sent.
2. The next screen asks permission to send content to AI companies (Guideline 5.1.2(i)). It says what is sent and names each company and its country. 同意，继续 = Agree and continue. 先不用 Agent = Not now (chats between people still work). The demo account has not agreed in advance, so you will see this screen.

WHAT TO TRY
3. 消息 (Messages) > "Weekend plans": a group with two demo people and one AI, Mochi. Type @, choose Mochi, ask something. The reply comes in a few seconds.
4. Open Mochi's own chat to talk one to one.

SAFETY (1.2)
- Report a message: touch and hold it > 举报. Report a person or a group: chat details > 举报此用户 / 举报这个群.
- Block: chat details > 拉黑此用户.
- A person checks every report within 24 hours and can remove a message for everyone or disable an account.
- Contact: support@haiyo.org, also in 设置 (Settings) > 联系我们.

PRIVACY
- Withdraw the AI permission: 设置 > 让 Agent 读我的话 (switch off).
- Delete the account: 设置 > 我的资料 > 删除账号. It asks for the password and becomes final after 14 days. Signing in before then cancels it, so you can try it with the demo account.
- Privacy policy: 设置 > 隐私政策.

NATIVE FEATURES (4.2)
Notifications that show the sender's picture and open the chat; the unread number on the icon; universal links; saving a picture straight to Photos; downloads through the share sheet; a native cannot-connect screen that retries by itself; iPad windows; light and dark appearance.

OTHER
- Adults 18+ only. Sign-up needs an invite code, to prevent abuse. The demo account needs none.
- No purchases, no ads, no tracking.
- Some people connect an AI tool that runs on their own computer. It only exchanges messages with the app; no code is downloaded to the device.
```

<!-- notes:zh -->
```text
Haiyo 是群聊应用。人和朋友聊天，每个人也可以做自己的 AI 助手（叫 Agent），拉进聊天里。界面是简体中文。

登录
1. 第一屏在“邮箱”“密码”里填演示账号，点“登录”。不会要验证码。
2. 接着一页请你同意把内容交给 AI 公司（5.1.2(i)）：写明交什么、每家公司的名字和国家。“同意，继续”或“先不用 Agent”（人和人的聊天照常能用）。演示账号没有预先同意，所以一定会看到这一页。

可以试的
3. “消息”里的“Weekend plans”：两位演示成员和一个 AI（Mochi）。输入 @，选 Mochi，问一句，几秒后会回答。
4. 打开和 Mochi 的单独对话。

安全（1.2）
- 举报消息：长按消息 > 举报。举报人或群：聊天详情 > 举报此用户 / 举报这个群。
- 拉黑：聊天详情 > 拉黑此用户。
- 每条举报由人在 24 小时内查看，可以对所有人移除消息或停用账号。
- 联系：support@haiyo.org，也在 设置 > 联系我们。

隐私
- 撤回 AI 同意：设置 > 让 Agent 读我的话（关掉）。
- 删除账号：设置 > 我的资料 > 删除账号。要输密码，14 天后不可恢复；这之前登录就会取消，所以可以用演示账号试。
- 隐私政策：设置 > 隐私政策。

原生功能（4.2）
带发送人头像、点开直达对话的通知；图标上的未读数；通用链接；图片直接存进“照片”；下载走分享面板；会自己重试的断网页；iPad 窗口；浅色和深色。

其他
- 只给 18 岁以上的人使用。注册要邀请码，是为了防滥用；演示账号不需要。
- 没有购买、广告和跟踪。
- 有的人会接入自己电脑上的 AI 工具，它和应用之间只来往消息，不会往设备上下载代码。
```

<!-- notes:ja -->
```text
Haiyoはグループチャットアプリです。友だちと話すほか、自分のAIアシスタント（Agent）を作ってチャットに参加させられます。画面は中国語（簡体字）です。

サインイン
1. 最初の画面で「邮箱」にデモ用メール、「密码」にパスワードを入れ、「登录」を押します。確認コードはありません。
2. 次の画面で、内容をAI企業へ送ることへの同意を求めます（5.1.2(i)）。送る内容、各社の名前と国を表示します。「同意，继续」＝同意して続ける。「先不用 Agent」＝今は使わない（人同士のチャットは使えます）。デモ用アカウントは事前に同意していないので、必ず表示されます。

試していただきたいこと
3.「消息」の「Weekend plans」：デモの参加者2人とAI（Mochi）のグループです。@を入力してMochiを選び、質問すると数秒で答えます。
4. Mochiとの1対1のチャットも開けます。

安全（1.2）
- メッセージの通報：長押し >「举报」。人・グループの通報：チャットの詳細 >「举报此用户」「举报这个群」。
- ブロック：チャットの詳細 >「拉黑此用户」。
- 通報は人が24時間以内に確認し、メッセージの削除やアカウントの停止を行います。
- 連絡先：support@haiyo.org（「设置」>「联系我们」）。

プライバシー
- AIへの同意の撤回：「设置」>「让 Agent 读我的话」をオフ。
- アカウント削除：「设置」>「我的资料」>「删除账号」。パスワードを確認し、14日後に確定します。それまでにサインインすると取り消されるので、デモ用アカウントで試せます。

ネイティブ機能（4.2）
送信者の画像付き通知から会話へ移動、アイコンの未読数、ユニバーサルリンク、「写真」への直接保存、共有シート、自動で再試行する接続エラー画面、iPadのウインドウ、ダークモード。

その他
- 18歳以上のみ。登録には不正利用防止のため招待コードが必要です（デモ用アカウントは不要）。
- 購入、広告、トラッキングはありません。
- 自分のパソコンのAIツールをつなぐ人もいますが、やり取りはメッセージだけで、端末にコードはダウンロードしません。
```

没做好就不能照写的三处：第 2 步（同意页）、「让 Agent 读我的话」开关、演示账号不预先同意。

### 5.5 隐私标签：按今天的代码

网页里收集的也要申报，因为网页就是应用的功能 [P1][P2]。全部「与身份关联」，**都不用于跟踪**，没有广告和统计。

| 苹果的类别 | Haiyo 存的 | 代码 | 用途 |
|---|---|---|---|
| 邮箱地址 | 账号邮箱；发信时给 Resend | `register.ts:21`、`mail-sender.ts:6` | App 功能 |
| 姓名 | 昵称（可能是真名） | `register.ts:23` | App 功能 |
| 邮件或短信 | 私聊和群消息；通知默认带开头一段，经苹果推送 | 表 `messages`；`push/detail.ts` | App 功能、个性化 |
| 照片或视频 | 图片、视频、头像、形象图 | `attachments/`、表 `agent_looks` | App 功能 |
| 音频数据 | 发出的录音 | `attachments/audio.ts` | App 功能 |
| 客户支持 | 举报的说明和附上的那条消息 | `social/content-reports.ts` | App 功能 |
| 其他用户内容 | Agent 设定、记忆、摘要、文件、备注名、提醒、投票的选择 | 迁移 008、151、154、160–162 等 | App 功能、个性化 |
| 联系人 | 好友、申请、拉黑（苹果把「社交关系」算在这里 [P1]） | 表 `friendships`、`blocks` | App 功能 |
| 搜索记录 | Agent 联网搜索用的词，随回复保存 | `messages/lookups.ts` | App 功能 |
| 用户 ID | 账号名和内部编号 | 表 `principals` | App 功能 |
| 设备 ID | 推送令牌 | 迁移 070 `push_devices` | App 功能 |
| 产品交互 | 读到哪里、登录时间和浏览器说明 | `002_core.sql:92` `read_seq`；表 `session` | App 功能 |
| 其他使用数据 | 用了哪个模型、多少点数 | 表 `usage_records`、`balance_ledger` | App 功能 |
| 其他诊断数据 | 服务器日志：路径、结果、IP | `app.ts:632-634` | App 功能 |
| 其他数据 | 自己接入的模型服务地址和密钥（加密） | 表 `providers` | App 功能 |

**不收集**：位置（图片里的拍摄地点在保存前就去掉了，`attachments/strip.ts:8`；时区不算）、健康、财务、购买、浏览记录、广告数据、崩溃数据、敏感信息。

壳的 `PrivacyInfo.xcprivacy` 今天只有 6 类（邮箱、用户 ID、设备 ID、消息、照片或视频、其他用户内容），还差 9 类，照表补齐（S）。

### 5.6 年龄分级

沿用 12-16 稿第 4 节，改两点：
- 「年龄确认」这一问：第一批只开日本、壳还没接年龄接口时答**否**；接好以后改**是** [S6]。
- 「约会与恋爱」：和虚拟伴侣的恋爱或性内容也算，答「是」就至少 18+ [A1][A2]。见问题 5。

### 5.7 只有主人

问题 5；以及账号里的操作（第 7 节末）。

## 6. 不在五项里、但同样会挡住提交

- **内容过滤**（1.2）：文字和别人发的图今天没有过滤，只有形象图有检查（`agents/look-moderation.ts`）。12-16 清单第 5 项，还在。
- **自己的 Agent 说了不该说的，没有举报入口**：`messageActions.js:167-168` 把自己的 Agent 排除在外。审核员在和 Mochi 的单独对话里长按，看不到「举报」（**推断**这会被问到）。加上去很小。
- **正式站点还没有**：`Store.xcconfig` 的主机是空的。

## 7. 要主人定的（每项一个问题）

1. 有人在同意页点了“先不用 Agent”。Ta 能照常和人聊天；有 Agent 的群，Ta 能看，但要点一下“同意”才能发言。这样行吗？（我建议行）
2. 账号彻底删除那天，给 Ta 发最后一封信，写明删了什么、留下什么。信的样子在图里，就这样写行吗？
3. 第一批先只开日本的商店，美国和其他地区等我把当地的规则补齐再加，行吗？（我建议行。美国有几个州新出了管“陪伴型 AI”的法，我们还没做到）
4. 条款里，运营者写你的法定姓名（商店页反正会显示），住址写“来信索取”，法律写你居住国的法律。这样填行吗？
5. 有人会把自己的 Agent 写成恋人。允许吗？（我建议允许，但不许露骨。商店页会多标一行“约会与恋爱”，分级仍是 18+）

**只有主人能动手的**：认可三份文本；找律师看责任、适用法律和日本一节；办日本电气通信事业的申报；建正式站点和发信域名；在 App Store Connect 里填名称、截图、隐私标签、年龄分级、演示账号、联系人姓名和带国家码的电话、声明非交易者、勾选店面；在正式站点跑 `demo:seed`；提交。

## 8. 占位符

| 写法 | 是什么 | 谁填 |
|---|---|---|
| `{{运营者姓名}}` | 法定姓名，三份文本共 3 处 | 主人 |
| `{{运营者居住国}}`、`{{运营者所在地}}` | 适用法律、法院 | 主人 |
| `{{正式站点}}` | 正式主机名 | 建站后 |
| `{{托管商}}` `{{存储商}}` `{{国家或地区}}` `{{日志天数}}` `{{备份保留天数}}` | 正式站点的事实 | 我照实填 |
| `{{公司（国家）}}` | 接收内容的公司 | 接口自动填 |
| `{{申请日期}}` | 注销申请的日期 | 程序填 |
| `{{链接}}` | 委员会网站的各国制度页 | 我，和律师核对 |

## 9. 出处（2026-12-23 搜索所见的摘录；标「二手」的不是官方）

苹果
- [G1] 审核指南 https://developer.apple.com/app-store/review/guidelines/
- [G2] 2026-10-16 改版 https://developer.apple.com/news/?id=92th7e5i （没查到更新的）
- [G3] App Store Connect 更新记录（12-09）https://developer.apple.com/help/app-store-connect/release-notes/
- [G4] 提交要求 https://developer.apple.com/news/?id=k1mtkt1k （2027 年 4 月的 SDK 要求在检索摘录里见到，链接是同一次检索的结果，提交前再核）
- [G5] 2025-11-13，5.1.2(i) 点名第三方 AI https://developer.apple.com/news/?id=ey6d8onl
- [G6] 开发者协议 3.3.3(P)，2026-10-29 版 https://developer.apple.com/support/terms/apple-developer-program-license-agreement/
- [D] 删除账号（新地址）https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/
- [AA] 年龄保障问答 https://developer.apple.com/support/age-assurance/
- [A1] 约会与恋爱、共享位置 https://developer.apple.com/news/?id=yxkh08us
- [A2] 分级定义 https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions/
- [A3] 德州，2026-06-04 起 https://developer.apple.com/news/?id=8jzbigf4
- [A4] 澳大利亚、巴西、新加坡等 https://developer.apple.com/news/?id=f5zj08ey
- [A5] https://developer.apple.com/documentation/declaredagerange/agerangeservice/iseligibleforagefeatures
- [A6] https://developer.apple.com/documentation/declaredagerange/requesting-people-share-their-age-range-with-your-app
- [A7] 苹果工程师在论坛的更正（26.2 才有）https://developer.apple.com/forums/thread/810754 、https://developer.apple.com/forums/tags/declared-age-range
- [A8] https://developer.apple.com/documentation/storekit/testing-age-assurance-in-sandbox
- [S1] 版本信息字段 https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/
- [S2] 应用信息字段 https://developer.apple.com/help/app-store-connect/reference/app-information/app-information/
- [S3] 商店搜索 https://developer.apple.com/app-store/search/
- [S4] 店面语言 https://developer.apple.com/help/app-store-connect/reference/app-information/app-store-localizations/
- [S5] 店面语言（旧页，美国一行只在这里见到）https://developer.apple.com/help/app-store-connect/reference/app-store-localizations/
- [S6] 设置年龄分级 https://developer.apple.com/help/app-store-connect/manage-app-information/set-an-app-age-rating/
- [P1] 隐私标签 https://developer.apple.com/app-store/app-privacy-details/
- [P2] 网页视图同样对待 https://developer.apple.com/support/user-privacy-and-data-use/

审核实例（开发者自述，不是苹果的规定）
- [R1] https://developer.apple.com/forums/thread/815109 、https://developer.apple.com/forums/thread/816140
- [R2] https://developer.apple.com/forums/thread/815842
- [R3] https://developer.apple.com/forums/thread/820209

美国
- [L1] 加州民法 1798.501 https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=CIV&sectionNum=1798.501
- [L2] AB 1856（第 184 章）https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202520260AB1856 ；定稿 https://legiscan.com/CA/text/AB1856/id/3458545/California-2025-AB1856-Chaptered.html ；参议院修正 https://calmatters.digitaldemocracy.org/bills/ca_202520260ab1856
- [L3] 阿拉巴马：起诉书 https://ccianet.org/wp-content/uploads/securepdfs/2026/10/2026-10-28-LITIG-CCIA-v.-Marshall-Alabama-ASAA.pdf ；暂停诉讼（二手）https://aldailynews.com/judge-grants-stay-in-app-store-age-verification-lawsuit-as-marshall-seeks-public-input-on-developing-rules/
- [L4] 纽约 §1702 https://www.nysenate.gov/legislation/laws/GBS/1702 ；§1700 定义 https://law.justia.com/codes/new-york/gbs/article-47/1700/
- [L5] 纽约州长公告 https://www.governor.ny.gov/news/governor-hochul-pens-letter-ai-companion-companies-notifying-them-safeguard-requirements-are
- [L6] 加州 SB 243 https://leginfo.legislature.ca.gov/faces/billNavClient.xhtml?bill_id=202520260SB243 ；§22601 https://law.justia.com/codes/california/code-bpc/division-8/chapter-22-6/section-22601/ （告知一条的定稿文字没逐字核到）
- [L7] 华盛顿 ESHB 2225（2026 年第 168 章）https://lawfilesext.leg.wa.gov/biennium/2025-26/Htm/Bills/Session%20Laws/House/2225-S.SL.htm
- [L8] 加州 SB 1119（第 190 章）https://leginfo.legislature.ca.gov/faces/billNavClient.xhtml?bill_id=202520260SB1119
- [L9] 第五巡回法院现状（二手）https://texaspolicyresearch.com/texass-meta-deal-is-regulation-by-settlement
- [L10] 2026-06-04 裁定 https://law.justia.com/cases/federal/appellate-courts/ca5/25-51073/25-51073-2026-06-04.html
- [L11] 德州 SB 2420 定稿 https://capitol.texas.gov/tlodocs/89R/billtext/html/SB02420F.HTM
- [L12] 犹他、路易斯安那（二手）https://www.alstonprivacy.com/louisiana-delays-app-store-accountability-effective-date-to-july-2027/ 、https://www.privacyworld.blog/2026/11/app-store-age-verification-laws-your-questions-answered-updated/

日本
- [J1] 修正法公布 https://www.ppc.go.jp/news/press/2026/260717/
- [J2] 罚则先行施行（二手）https://jitsumu-guide.com/personal-data-protection-reform-guide/
- [J3] 总务省手引，令和 8 年 11 月 4 日 https://www.soumu.go.jp/main_content/001099909.pdf
- [J4] 外国第三者提供指南 https://www.ppc.go.jp/personalinfo/legal/guidelines_offshore/
- [J5] 生成 AI 的提醒 https://www.ppc.go.jp/files/pdf/230602_alert_generative_AI_service.pdf
- [J6] 消费者契约法逐条解说 https://www.caa.go.jp/policies/policy/consumer_system/consumer_contract_act/annotations （第 8 条第 3 项条文没逐字核到，请律师确认）
- [J7] 通则编指南（令和 8 年 6 月修订），法第 32 条 https://www.ppc.go.jp/files/pdf/260614_guidelines01.pdf
- [J8] 美国 https://www.ppc.go.jp/enforcement/infoprovision/laws/offshore_report_america/ ；新加坡 https://www.ppc.go.jp/enforcement/infoprovision/laws/offshore_report_singapore/
- [J9] 电气通信事业参入手册 https://www.soumu.go.jp/main_content/000477428.pdf

别家的做法
- [E1] https://www.apple.com/legal/privacy/data/en/chatgpt-extension/
- [E2] https://support.apple.com/guide/iphone/use-chatgpt-with-apple-intelligence-iph00fd3c8c2/ios
- [E3] LINEヤフー 发布 https://www.lycorp.co.jp/ja/news/release/021041/
- [E4] 使用指南 https://guide.line.me/ja/services/chat-agenti.html
- [E5] 使用条件 https://terms2.line.me/Chat_AI_Agenti_tos_V3?lang=ja
- [E6] https://faq.whatsapp.com/623460230302218 、群 https://faq.whatsapp.com/1455734669560058/
- [E7] https://support.discord.com/hc/en-us/articles/212500837-How-to-Delete-your-Discord-Account
- [E8] 用户帖引用的说明（二手）https://support.discord.com/hc/en-us/community/posts/14126152635287-Please-Make-Account-Deletion-Better-Add-more-Privacy
- [E9] https://www.notion.com/help/delete-your-account
- [E10] https://help.openai.com/en/articles/12652064-age-prediction-in-chatgpt
