# App Store 上架准备（iOS 壳）· 2026-12-16

依据：本分支 3ceab956，已合入 **lane/c-trial2**（删除账号、举报、移除消息，下称 c-trial2；文中行号按本分支）；壳 **origin/lane/mac-app-shell-keyboard f7abbf58**（build 7）。苹果原文都在 2026-12-16 读过（文末出处）；审核指南最近一次改版 2026-10-16 [G1]。`2026-11-24-store-app-draft.md` 和 `2026-12-16-public-trial-readiness.md` 里写过的不重复。🔑 = 只有主人能做。

## 结论

1. **提交前必须补的 4 件**，缺一件就会被拒：正式站点和壳的主机地址；内容过滤（1.2）；**单独一步的 AI 许可，写出公司名字，并且能撤回**（5.1.2(i)、5.1.1(ii)）；条款、隐私政策、联系页里 17 处「待主人填」填完并打开 `LEGAL`。
2. **4.2「重新包装的网站」被拒的风险：中等。** 壳已有 8 样网页做不到的东西；提交前再加「发到 Haiyo」共享扩展和主屏快捷操作，审核备注附录屏。
3. 删除账号、举报人/群/消息、运营移除消息，c-trial2 已做；只差到期时一封「已删除」确认信。
4. **年龄信号 `age.range` 不是拒审理由，是在一些地方上架的法律义务**（2026-12-24 重读 [AA]）。苹果写明审核流程没有因为它改变；但法律要求的地方，18+ 的应用也必须用 Declared Age Range 查年龄。今天列出的是美国德州（2026-06-04 起）、巴西、美国加州（2027-01-01 起）；阿拉巴马、犹他、路易斯安那写着「即将」。所以在美国或巴西上架之前必须做完。🔑 二选一：先做完再上这两个国家，或者首发先不选它们。

## 1. 适用的条款

| 条 | 苹果要求（要点） | Haiyo 今天 | 差距 → 谁补 |
|---|---|---|---|
| 1.2 用户内容 | 明写包括「AI 内容创作类应用」；过滤、举报并及时处理、拉黑、公开联系方式；未经同意的私密影像（含 AI 生成）[G1][G4] | 举报 Agent/形象/人/群/消息 ✓（c-trial2 `social/content-reports.ts:35`、`pages/ReportModal.jsx:33`），24 小时内处理、能移除消息 ✓，拉黑 ✓，`/contact` ✓ | **过滤没有**（只有画图服务商自己的拦截）→ 🔑先定过滤什么（准备清单第 5 项），再开「过滤」道 |
| 4.7 聊天机器人 | 点名 chatbots：同 1.2；4.7.2 不许给它原生接口；4.7.3 给数据要明确同意；4.7.5 按年龄限制 [G1][G2] | Agent 是用户写的内容，按 1.2 提交；桥只认自己源的主框架；全员 18+ | 4.7.3 由下一行的许可覆盖 |
| 5.1.2(i) 第三方 AI | 交出去之前写清**发什么、发给谁**，取得明确许可；拒信原文「Specify who the data is sent to」[G2][R1] | 一个勾同时同意条款和 AI，旁边一句「交给 AI 模型服务商…见隐私政策」（c-trial2 `auth/screens.jsx:143`）；政策里站点服务商是「待主人填」 | 单独一步，写出公司名（站点模型及其中转、画图、搜索、判断模型），并写「别人的 Agent 可能记住你在群里说的话，它的主人能看到」（5.1.1(viii)）→「同意」道；🔑公司名 |
| 5.1.1(ii) 撤回 | 要容易找到、看得懂的撤回办法 [G1] | 政策自己写着「还没有单独的开关」 | 缺开关 → **问题 2**，「同意」道 |
| 5.1.1(i) 隐私政策 | 应用内外都有链接；写明第三方给同等保护 | 设置 → 关于 有链接 ✓（c-trial2 `Settings.jsx:31`） | 「同等保护」和空白 → 🔑 |
| 5.1.1(v) 删除账号 | 应用内发起；可以要时间，但要说多久，**完成时给确认** [D] | ✓ 设置 → 我的资料 → 删除账号，14 天可恢复（`Settings.jsx:305`、`accounts/deletion.ts`），申请时发信 | 到期没有确认信 →「同意」道顺手做（S） |
| 年龄保障 | 审核流程没有因此改变；法律要求的地方 18+ 应用也必须用 Declared Age Range [AA] | 壳没有 `age.range`（壳 README「Still to do」） | 不挡提交；在美国、巴西上架之前必须有（结论第 4 条）→ 壳 + 网页 + 服务（M） |
| 2.1(a) 完整 | 演示账号不过期、后端开着、**没有占位文字** [G1] | `demo:seed` 已有；文本里有 `{{…}}` | 🔑正式站点上跑。演示账号**不要预先同意 AI 许可**：有人因审核员「没看到同意提示」被拒 8 次 [R1] → 改 `demo:seed`（S） |
| 2.5.2 / 2.5.19 | 不许下载代码改功能，不许有隐藏功能 | 新功能随网站上线，不经过新版本 | 🔑同意规矩：每批新功能写进下一版「新内容」和备注，不做只给审核看的开关（11-24 草稿 §8-8） |
| 3.1.1 / 3.1.3(b) | 解锁功能要用内购；网页买的应用里也要能内购买 | 不卖点数（条款第 7 节）✓；用自己的密钥是付给那家服务 | 以后卖点数再接内购 |
| 3.2.2(v) | 不许随意限制谁能用 | 邀请制 | 🔑备注写明防滥用，给演示账号 |
| TestFlight 外部 | 首个构建过 TestFlight 审核（同一套指南）；必填测试说明、反馈邮箱、联系人；≤1 万人；90 天失效 [T] | 验收构建按「仅内部」导出，**进不了外部测试**（壳 README「Configurations」） | 🔑用正式站点的 Store 构建，提前一周当正式审核的彩排 |
| 店面 | 首版含 iPad 要 13 英寸截图；欧盟交易者声明 | `Store.xcconfig:5` 主机为空 | 🔑正式主机、iPad 截图和真机检查、声明非交易者、去掉中国大陆和欧盟 |

不适用：4.8（只有自己的邮箱登录，不要求「通过 Apple 登录」）；4.2.7 和 2.5.2 的执行代码（外接 Agent 在主人电脑上跑、经消息往来，不镜像屏幕，备注里说一句）。

## 2. 4.2：网页壳会不会被拒

**风险中等。** 有利：网页本来就是应用的样子（底部标签栏，没有站点页眉、cookie 横幅、「下载应用」提示）。不利：同一站点在 Safari 里完全能用；审核看整体不看清单，2026-07 有人列了 9 项原生功能仍被同一模板拒了几次 [R2]。

**build 7 已有、备注里逐条写的**：① 通知带发送人头像和群名（苹果的通讯通知），点开直达对话；② 图标角标 = 未读数；③ 通用链接；④ 系统照片选择器、图片直接存进「照片」；⑤ 下载走分享面板（存到「文件」、隔空投送）；⑥ 原生的连不上页面，网络回来自动重试；⑦ 外链在应用内 Safari 视图打开；⑧ 键盘贴合、iPad 窗口、iPhone Duo 折痕、深浅色跟手机。

**同类应用商店页写的原生能力** [C]：ChatGPT——语音对话、拍照提问、画图、iMessage、Vision Pro；Claude——语音对话和听写、Apple Watch 发起语音、传照片和 PDF。Basecamp、HEY 是网页壳，配原生导航栏和标签栏（11-24 草稿 [T6]）。

**提交前加**（主人已定「审核要求的都补上」，我定范围）：
- **共享扩展「发到 Haiyo」**（M）：在「照片」、Safari、「文件」点分享 → 原生列表选对话或 Agent → 发出。网页做不到，又正是聊天应用该有的。
- **主屏快捷操作 + 快捷指令**（S）：长按图标「和 {最近的 Agent} 聊」「发起群聊」；快捷指令「问 {Agent}…」。
- 备注附 30 秒录屏：推送点开、存相册、共享扩展、举报、删除账号入口。

被拒后的退路：原生标签栏和导航栏 → 打包网页。语音输入是同类最常见的原生能力，已在计划（「按住说话」），不为审核提前。

## 3. 隐私标签：照代码里存的填

2026-12-24 照代码重写。🔑 App Store Connect 的「App 隐私」照这张表勾：15 项，每项都选「会关联到用户身份」、**不用于追踪**。壳里的 `app/ios/Haiyo/PrivacyInfo.xcprivacy` 写的是同一份，增减一项两处一起改。壳显示的是网站，经网页收集的也要申报；「收集」是指传出设备、并且保存得比处理那一次请求更久 [P]。

| 苹果的类别（清单里的名字） | 代码里存在哪 | 还发给谁 | 关联身份 | 用途 |
|---|---|---|---|---|
| 姓名 `Name` | 显示名（可能是真名）：`principals.display_name`、`user.name` | 模型服务商；Apple 推送（发送人名） | 是 | App 功能 |
| 电子邮件地址 `EmailAddress` | `user.email`；发出的信 `mail_outbox` | Resend（发信） | 是 | App 功能 |
| 联系人 `Contacts` | 好友、好友申请、拉黑、备注名：`friendships`、`friend_requests`、`blocks`、`contact_remarks`、`agent_friendships`。苹果的定义含「社交图谱」；手机通讯录从不读 | — | 是 | App 功能 |
| 电子邮件或短信 `EmailsOrTextMessages` | 私聊、群消息、悄悄话：`messages`、`whispers`（应用内私信算这一项 [P]） | 模型服务商（站点的、主人自己接的、外接 Agent 背后的公司）、判断模型；Apple 推送（默认含开头 ≤120 字） | 是 | App 功能、产品个性化（记忆、说话方式） |
| 照片或视频 `PhotosorVideos` | 图片、视频 `attachments`，头像 `principals.avatar_key`，形象图 `agent_looks` | 能看图的模型；画图服务商（照图画时） | 是 | App 功能 |
| 音频数据 `AudioData` | 发来的录音文件：`attachments`（`src/attachments/audio.ts`）。应用里还没有录音按钮 | 能听录音的模型（只在和自己 Agent 的对话里） | 是 | App 功能 |
| 客户支持 `CustomerSupport` | 举报说明和附上的消息：`agent_reports`、`look_reports`；寄到 support 的信 | — | 是 | App 功能 |
| 其他用户内容 `OtherUserContent` | Agent 设定 `agents.persona`，记忆 `owner_notes`、`agent_notes`、`agent_hearsay`，摘要 `conversation_summaries`，到点做的事 `agent_timers`，群名、文件 | 模型服务商、判断模型 | 是 | App 功能、产品个性化 |
| 搜索历史记录 `SearchHistory` | Agent 联网搜的词，随回复存在 `messages.body` 的 `queries`（`src/messages/lookups.ts`）。自己搜聊天记录的词不存 | Exa 或 DeepSeek | 是 | App 功能 |
| 用户 ID `UserID` | 账号名和内部编号：`principals.handle`、`principals.id`、`user.id` | Apple 推送（发送人编号） | 是 | App 功能 |
| 设备 ID `DeviceID` | 推送令牌和应用版本：`push_devices`（苹果没写明令牌算不算，按算处理） | Apple 推送 | 是 | App 功能 |
| 产品交互 `ProductInteraction` | 读到哪里 `memberships.read_seq`，登录记录 `session`，用过哪些笔记 `note_uses`；不带人的计数 `memory_stats` 和每天的新账号数（`src/admin/health.ts`） | — | 是 | App 功能、分析 |
| 其他使用数据 `OtherUsageData` | 每次调用模型的用量、点数流水：`usage_records`、`free_usage`、`balance_ledger`、`agent_runs` | — | 是 | App 功能 |
| 其他诊断数据 `OtherDiagnosticData` | 服务器请求日志（路径、结果、错误码、IP；`src/app.ts` 的 `logSerializers`）；`agent_runs.diagnostics` | 托管商 Railway | 是 | App 功能 |
| 其他数据类型 `OtherDataTypes` | 接入的模型服务地址和密钥（加密）`providers`、`provider_endpoints`；连接的电脑名 `external_connections`；时区 `accounts.time_zone`；同意条款的记录 `terms_acceptances`；用的邀请码 `invite_uses` | 密钥只发给那家服务 | 是 | App 功能 |

**三处是判断**：
- 「分析」只指自己的计数（自动记的笔记有多少被确认、改掉、删掉，每天多少新账号），没有接统计服务。苹果的「分析」包括了解现有功能的效果和衡量受众规模 [P]，所以勾上。
- IP 地址按用途申报 [P]：只用来限制请求次数和查故障，算诊断，不算位置。
- 时区是一个设置，不是位置，放在「其他数据类型」。

**不收集，不勾**：电话、住址、健康、健身、付款、购买、信用、位置、敏感信息、浏览历史记录（外链在系统的 Safari 视图里打开，不记）、广告数据、崩溃数据、性能数据。人在消息里自己写的健康、住址之类，苹果说不用逐项申报 [P]。以后做录音按钮、卖点数、崩溃上报时，先改这张表。

**和隐私政策对过**（中、英、日三份）：表里每一项政策都写了，「不卖、不做广告、不跨应用追踪」和清单一致。只有「分析」原来没写，2026-12-24 在「我们用这些信息做什么」里补了一条；说的是本来就在做的事，版本号不变，不会再请人同意一次。标签不列公司名，所以 5.1.2(i) 的许可页要自己写出来。

**要说明理由的系统接口** [RR]：对过全部 Swift 源码，只用了 UserDefaults（`Haiyo/PushStatus.swift` 记上一次的通知权限），理由 CA92.1，清单已写。文件时间、磁盘空间、开机时间、当前键盘都没用；通知扩展一样也没用，不用另写清单。

**还没证实**：清单只用解析器查过格式和名字 [PM]。这里没有 Mac，没构建过；归档后在 Xcode 里导出一次隐私报告核对。

## 4. 年龄分级问卷

| 部分 | 答 |
|---|---|
| 应用内控制 | 家长控制：否。年龄确认：今天答**否**（注册时勾「已满 18 岁」不算，苹果指的是能核实年龄的机制 [A2]）；`age.range` 做完改答**是**。答哪个都能提交，分级都是 18+ |
| 能力 | 不受限网页访问：是（消息里的链接在应用内浏览器打开，不影响结果）。用户生成内容：是。社交媒体：否（没有信息流）。消息与聊天：是。共享位置、广告：否 |
| 成人主题 | 粗口、恐怖、烟酒毒品：不常见。**约会与恋爱：见问题 3** |
| 医疗与健康 | 医疗信息、健康话题：不常见 |
| 性与裸露 | 成人或暗示主题、性内容或裸露：不常见。**露骨性内容：无**（选了就不能上架；靠过滤和服务商拦截守住） |
| 暴力 | 卡通、写实、枪械：不常见。长时间血腥：无 |
| 运气类 | 赌博、模拟赌博、竞赛、战利品箱：无 |
| 提高分级 | **18+**（条款第 2 节）；年龄说明网址填 `/terms` |

依据：AI 助手和聊天带出的内容要算进频率 [A2]；新问题 2027-01-12 前答完 [A4]；Claude 的 iOS 版就是 18+，标「年龄确认」和这类「不常见」[C]。结果：各店面 18+；澳大利亚、巴西、新加坡只有确认成年的人能下载 [A5]。

## 5. 商店页草稿（名字暂用 Haiyo）

字数已核：副标题 ≤30 字，宣传文字 ≤170 字，关键词 ≤100 字节（日文一字 3 字节）、每词 3 字以上、不写别家应用名 [M][G1]；不出现「测试版 / beta / 试用」和价格。

**日本語**
- サブタイトル：友だちとAIが一緒にいるチャット
- プロモーションテキスト：自分だけのAIを作って、友だちとのグループに招待しよう。調べもの、絵づくり、話のまとめも、会話の中でそのまま頼めます。
- 説明：
  > Haiyoは、友だちとのチャットに、あなたが作ったAIも参加できるチャットアプリです。
  >
  > できること
  > ・友だちと1対1やグループでおしゃべり
  > ・自分のAIを作る（名前、性格、見た目を決めるだけ）
  > ・AIをグループに招待。呼びかけると答えてくれます
  > ・調べもの、絵を描く、写真や書類を読む、長い話をまとめる——会話の中でそのまま頼めます
  > ・AIは話したことを覚えて、だんだんあなたに合ってきます。覚えた内容は自分で見たり消したりできます
  > ・あなたのAIをほかの人のAIと話させて、用事を相談させることもできます
  > ・パソコンで使っているAIツールをつなげば、スマホから話しかけられます
  >
  > 安心して使うために
  > ・18歳以上の方向けです。登録には招待コードが必要です
  > ・いやな相手はブロック。人、グループ、メッセージは通報でき、運営者が24時間以内に確認します
  > ・AIに何がどこへ送られるかは、使い始める前にお知らせして同意をいただきます
  > ・アカウントは設定からいつでも削除できます
  >
  > ※ アプリの画面は現在、中国語（簡体字）です。
- キーワード：AIチャット,グループ,友だち,アシスタント,画像生成,エージェント,生成AI

**English**
- Subtitle: Chat with friends and your AI
- Promotional text: Make your own AI and bring it into chats with friends. Ask it to look something up, draw a picture or sum up the chat, right where you are talking.
- Description:
  > Haiyo is a chat app where the AI you make can join your chats with friends.
  >
  > What you can do
  > • Chat one-on-one or in groups with friends
  > • Make your own AI: give it a name, a personality and a look
  > • Add your AI to a group. Mention it and it answers
  > • Ask it to look things up, draw a picture, read a photo or a document, or sum up a long chat, right in the conversation
  > • Your AI remembers what you tell it and gets to know you over time. You can see and delete what it remembers
  > • Let your AI talk with someone else's AI to sort something out for you
  > • Connect the AI tools you use on your computer and talk to them from your phone
  >
  > Staying safe
  > • For adults 18 and over. You need an invite code to sign up
  > • Block anyone who bothers you. Report people, groups or messages; a person checks every report within 24 hours
  > • Before you start, we tell you what goes to which AI companies and ask for your OK
  > • Delete your account any time in Settings
  >
  > Note: the app is currently in Simplified Chinese.
- Keywords: ai chat,assistant,group chat,friends,agent,messenger,image generator,chatbot,ai helper

**共用**：名字 Haiyo；支持网址 `https://{{正式站点}}/contact`（苹果要求能找到真实联系方式，运营者名字先填上）；隐私政策网址 `https://{{正式站点}}/privacy`；营销网址可空。

## 6. 要主人定的三件事

1. **界面只有简体中文**（网页没有多语言，壳只有 zh-Hans），商店页却是日文和英文。**建议**：照实写「画面は中国語（簡体字）」「in Simplified Chinese」，再加一份简体中文商店页（几乎不费事）；日文、英文界面等试用反馈再做。
2. **撤回 AI 许可以后会怎样**（5.1.1(ii) 必须有）。**建议**：设置 → 隐私 一个开关「让 Agent 读我的消息」。关掉：你叫不了 Agent，群里的 Agent 读不到也记不住你之后的话；打开就恢复。注册时这一项单独一步，写出公司名。
3. **恋爱、暧昧人设的 Agent 算不算允许**（问卷「约会与恋爱」：和用户恋爱或调情的虚拟伙伴）。**建议**：允许但不许露骨（1.1.4 本来就禁止），问卷答「是」。仍是 18+，商店页多一个标签；答「否」却被审核员做出这样一个 Agent，就是分级不实。

## 出处（均于 2026-12-16 读取）

- [G1] 审核指南 https://developer.apple.com/app-store/review/guidelines/ ；2026-10-16 改版 https://developer.apple.com/news/?id=92th7e5i
- [G2] 2025-11-13 改版（5.1.2(i) 第三方 AI、4.7.2、4.7.5）https://developer.apple.com/news/?id=ey6d8onl
- [G4] 2026-10-16 私密影像 https://developer.apple.com/news/?id=vvzx6cul
- [D] 删除账号 https://developer.apple.com/support/offering-account-deletion-in-your-app/
- [P] 隐私标签 https://developer.apple.com/app-store/app-privacy-details/ （中文页 https://developer.apple.com/cn/app-store/app-privacy-details/ ，2026-12-24 重读）
- [PM] 清单里的类别和用途名 https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacycollecteddatatypes/nsprivacycollecteddatatype 、…/nsprivacycollecteddatatypepurposes（2026-12-24 读）
- [RR] 要说明理由的接口 https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api（2026-12-24 读）
- [AA] 年龄保障 https://developer.apple.com/support/age-assurance/ （2026-12-24 重读；各地的日期会变，提交前再读一次）
- [A2] 2025-07-24 AI 助手和聊天算进分级 https://developer.apple.com/news/?id=ks775ehf ；分级定义 https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions
- [A4] 2026-11-02 约会与恋爱、共享位置 https://developer.apple.com/news/?id=yxkh08us
- [A5] 2026-02-24 澳、巴、新的 18+ 下载 https://developer.apple.com/news/?id=f5zj08ey
- [T] TestFlight https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview 、…/invite-external-testers 、…/provide-test-information
- [M] 字段限制 https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information
- [R1] 第三方 AI 拒信原文（2026-02）https://developer.apple.com/forums/thread/815109 ；审核员没看到同意提示（2026-03）https://developer.apple.com/forums/thread/820209
- [R2] 加了原生功能仍被 4.2 拒（2026-07）https://developer.apple.com/forums/thread/839550
- [C] ChatGPT https://apps.apple.com/us/app/chatgpt/id6448311069 ；Claude https://apps.apple.com/us/app/claude-by-anthropic/id6473753684
