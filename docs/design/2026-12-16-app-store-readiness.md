# App Store 上架准备（iOS 壳）· 2026-12-16

依据：本分支 10f66658；**lane/c-trial2 61347205**（删除账号、举报、移除消息，下称 c-trial2）；壳 **origin/lane/mac-app-shell-keyboard f7abbf58**（build 7）。苹果原文都在 2026-12-16 读过，见文末 [出处]。审核指南最近一次改版是 2026-10-16 [G1]。上一份 `2026-11-24-store-app-draft.md` 和 `2026-12-16-public-trial-readiness.md` 里已经写过的不重复。🔑 = 只有主人能做。

## 结论

1. **提交前必须补的 5 件**（缺一件就会被拒）：正式站点和壳的主机地址；内容过滤（1.2）；**单独的 AI 许可，要写出公司名字，并且能撤回**（5.1.2(i)、5.1.1(ii)）；年龄信号 `age.range`；条款和隐私政策里 17 处「待主人填」填完，打开 `LEGAL`。
2. **4.2「重新包装的网站」**：被拒的风险**中等**。壳已经有 8 样网页做不到的东西；提交前再加「共享到 Haiyo」扩展和主屏快捷操作，审核备注里附一段录屏。
3. 删除账号、举报人/群/消息、运营移除消息，c-trial2 已经做了；只差一封「删除已完成」的邮件。

## 1. 适用的条款

| 条 | 苹果现在要求（要点） | Haiyo 今天 | 差距 | 谁补 |
|---|---|---|---|---|
| 1.2 用户内容 | 写明包括「AI 内容创作类应用」。四样：过滤、举报并及时处理、拉黑、公开联系方式；未经同意的私密影像（含 AI 生成）要处理 [G1][G4] | 举报 Agent/形象/人/群/消息 ✓（c-trial2 `social/content-reports.ts:35`，`pages/ReportModal.jsx:33`）；运营 24 小时内处理、能移除消息 ✓；拉黑 ✓；`/contact` ✓ | **过滤没有**（画图只有服务商自己的拦截） | 🔑先定过滤什么（准备清单第 5 项）→ 新道「过滤」 |
| 4.7 聊天机器人 | 不在二进制里的软件（点名 chatbots）：同 1.2 的三样；4.7.2 不许把原生接口给它；4.7.3 每次给数据要明确同意；4.7.5 按年龄限制 [G1][G2] | 别人的 Agent 是用户写的内容，按 1.2 提交；桥只认自己源的主框架（壳 README「Bridge」）；全员 18+ | 4.7.3 靠下面 5.1.2(i) 的许可覆盖 | 同 5.1.2(i) |
| 5.1.2(i) 第三方 AI | 交给第三方 AI 前，**写清楚发什么、发给谁**，取得明确许可。拒信原文要求「Specify who the data is sent to」[G2][R1] | 一个勾同时同意条款和 AI，旁边一句「会交给 AI 模型服务商…见隐私政策」（c-trial2 `auth/screens.jsx:143`）；隐私政策里站点服务商名字是「待主人填」 | 要单独一步、写出公司名（站点模型、经过的中转、画图、搜索、判断模型），还要写上「别人的 Agent 可能记住你在群里说的话，它的主人能看到」（5.1.1(viii)） | 新道「同意」；🔑写出公司名 |
| 5.1.1(ii) 撤回同意 | 要有容易找到、容易看懂的撤回办法 [G1] | 隐私政策自己写着「还没有单独的开关」 | 缺开关 | **问题 2** → 新道「同意」 |
| 5.1.1(i) 隐私政策 | 应用内和商店里都有链接；写明第三方给出同等保护 [G1] | 设置 → 关于 有链接 ✓（c-trial2 `Settings.jsx:31`）；文本齐 | 「同等保护」待主人确认；11 处空白 | 🔑 |
| 5.1.1(v) 删除账号 | 应用内发起；可以要时间，但要说明多久，**完成时给确认** [D] | ✓ 设置 → 我的资料 → 删除账号，14 天可恢复（c-trial2 `Settings.jsx:305`，`accounts/deletion.ts`），申请时发信 | 14 天到期时没有确认信 | 「同意」道顺手做（S） |
| 年龄保障 | 法律要求的地方 18+ 应用也要用 Declared Age Range；26.5 SDK 起返回 `confirmed` [AA] | 壳没有 `age.range`（README「Still to do」） | 必须做 | 壳道 + 网页 + 服务（M） |
| 2.1(a) 完整 | 演示账号不过期、后端开着、**没有占位文字** [G1] | `demo:seed` 已有；文本里有 `{{…}}` | 正式站点上跑；演示账号**不要预先同意 AI 许可**，让审核员看到那一步（有人因审核员没看到同意页被拒 [R1]） | 🔑 + 改 `demo:seed`（S） |
| 2.5.2 / 2.5.19 | 不许下载代码改功能；不许有隐藏功能 [G1] | 壳加载线上站点，新功能不经过新版本 | 每批新功能写进下一版「新内容」和审核备注；不做只给审核看的开关 | 🔑同意这条规矩（11-24 草稿 §8 第 8 条） |
| 3.1.1 / 3.1.3(b) | 解锁功能要用内购；网页买的东西应用里也要能内购买 [G1] | 不卖点数，点数不能买卖（条款第 7 节）✓；用自己的模型密钥是付给那家服务 | 以后卖点数就要接内购 | 以后 |
| 3.2.2(v) | 不许随意限制谁能用 | 邀请制 | 备注写明是防滥用，给演示账号 | 🔑 |
| 4.2 / 4.2.2 | 要超出「重新包装的网站」 | 见第 2 节 | 见第 2 节 | 壳道 |
| 4.2.7、2.5.2 | 远程桌面、执行代码 | 外接 Agent 是在主人电脑上运行、经消息往来，不是镜像屏幕，应用里不执行代码 | 备注里一句话说明 | — |
| 4.8 登录 | 用第三方登录才要配「通过 Apple 登录」 | 只有自己的邮箱登录 | — | — |
| 隐私标签、年龄分级 | 见第 3、4 节；新问题 2027-01-12 前答完 [A4] | 隐私清单少「音频」等（`PrivacyInfo.xcprivacy`） | 清单照第 3 节补齐 | 壳道（S）；🔑填表 |
| TestFlight 外部测试 | 第一个构建要过 TestFlight 审核（同一套指南）；必填测试说明、反馈邮箱、联系人；最多 1 万人；构建 90 天失效 [T] | 验收构建用 `testFlightInternalTestingOnly` 导出，**进不了外部测试**（壳 README「Configurations」） | 外部测试只能用正式站点的 Store 构建；建议当作正式审核的彩排，提前一周做 | 🔑 |
| 店面与其他 | iPad 首版要 13 英寸截图；欧盟交易者声明 | `Store.xcconfig:5` 主机为空 | 🔑正式主机、iPad 截图和真机检查、声明非交易者、店面去掉中国大陆和欧盟 | 🔑 |

## 2. 4.2：网页壳会不会被拒，壳要拿出什么

**风险：中等。** 好的一面：网页本来就是应用的样子（底部标签栏，没有站点页眉、cookie 横幅、「下载应用」提示）。坏的一面：同一个站点在 Safari 里完全能用；审核看的是整体，不是清单——2026-07 有人列了 9 项原生功能仍被同一模板拒了几次 [R2]。

壳 build 7 已有，备注里逐条写出：
1. 通知带发送人头像和群名（苹果的「通讯通知」），点开直达那个对话；2. 图标角标等于未读数；3. 通用链接打开对话；4. 系统照片选择器、图片直接存进「照片」；5. 文件下载后用分享面板（存到「文件」、隔空投送）；6. 连不上时的原生页面，网络回来自动重试；7. 外部链接在应用内的 Safari 视图打开；8. 键盘贴合、iPad 窗口和 iPhone Duo 折痕、深浅色跟手机。

同类应用的商店页上写的原生能力（2026-12-16 读）[C]：ChatGPT——语音对话、拍照提问、画图、iMessage 里用、Vision Pro；Claude——语音对话和听写、Apple Watch 上发起语音、上传照片和 PDF。37signals 的 Basecamp、HEY 是网页壳，用的是原生导航栏和标签栏（11-24 草稿 [T6]）。

**提交前加两样**（我定：主人已定「审核要求的东西全部补上」）：
- **A. 共享扩展「发到 Haiyo」**（M）：在「照片」、Safari、「文件」里点分享 → 原生列表选一个对话或 Agent → 发过去。网页做不到，又正是聊天应用该有的。
- **B. 主屏快捷操作 + 快捷指令**（S）：长按图标出现「和 {最近的 Agent} 聊」「发起群聊」；快捷指令里「问 {Agent}…」。
- 审核备注附 30 秒录屏：推送点开、存相册、共享扩展、举报、删除账号入口。

**被拒以后的退路**（按顺序）：原生标签栏和导航栏（Basecamp 的做法）→ 打包网页。语音输入是同类最常见的原生能力，已在计划里（「按住说话」），不为审核提前。

## 3. 隐私标签：照实际存的和发出去的

壳显示的是网站，苹果说「经网页收集的也要申报」[P]。全部「与身份关联」，全部**不用于追踪**，没有广告和分析。

| 苹果的类别 | Haiyo 存的（隐私政策「What we keep」） | 还发给谁 | 用途 |
|---|---|---|---|
| 联系信息 · 邮箱 | 账号邮箱 | Resend（发信） | App 功能 |
| 联系信息 · 姓名 | 显示名（可能是真名） | 模型服务商（成员名字）；Apple 推送（发送人名） | App 功能 |
| 用户内容 · 邮件或短信 | 私聊和群里的消息 | 模型服务商（站点的、主人自己接的、外接 Agent 背后的公司）、判断模型；Apple 推送（默认含开头最多 120 字） | App 功能、个性化（记忆） |
| 用户内容 · 照片或视频 | 发的图片和视频、头像、形象图 | 能看图的模型；画图服务商（照着图画时） | App 功能 |
| 用户内容 · 音频数据 | 发的录音 | 能听录音的模型（只在和自己 Agent 的专属对话里） | App 功能（**清单要补**） |
| 用户内容 · 客户支持 | 举报说明和附上的那条消息、发到 support 的信 | — | App 功能 |
| 用户内容 · 其他 | Agent 设定、记忆、摘要、文件、备注名 | 模型服务商、判断模型 | App 功能、个性化 |
| 通讯录 | 好友、好友申请、拉黑（苹果的定义含「社交关系」） | — | App 功能 |
| 搜索记录 | Agent 联网搜索的搜索词（随回复保存） | Exa 或 DeepSeek | App 功能 |
| 标识符 · 用户 ID | 账号名、内部编号 | Apple 推送（发送人编号） | App 功能 |
| 标识符 · 设备 ID | 推送令牌 | Apple 推送 | App 功能 |
| 使用数据 · 产品交互 | 每个对话读到哪里、登录记录 | — | App 功能 |
| 使用数据 · 其他 | 每次调用模型的用量、点数流水 | — | App 功能 |
| 诊断 · 其他 | 服务器日志（路径、结果、错误码、IP） | 托管商 Railway | App 功能 |
| 其他数据 | 主人接入的模型服务地址和密钥（加密） | 只发给那家服务 | App 功能 |

**不收集**：位置（时区不算）、健康、财务、购买、浏览记录、广告数据、崩溃数据、敏感信息。壳的 `PrivacyInfo.xcprivacy` 今天只列了邮箱、用户 ID、设备 ID、消息、照片、其他内容，照上表补齐（壳道，S）。标签不列公司名，所以 5.1.2(i) 的许可页必须自己写出公司名。

## 4. 年龄分级问卷的答案

| 部分 | 答 |
|---|---|
| 应用内控制 | 家长控制：否。年龄确认：**是**（`age.range` 做完才能这样答，也才能提交） |
| 能力 | 不受限网页访问：是（消息里的链接在应用内浏览器打开；不影响结果）。用户生成内容：是。社交媒体：否（没有信息流和推荐）。消息与聊天：是。共享位置：否。广告：否 |
| 成人主题 | 粗口、恐怖、烟酒毒品：不常见。**约会与恋爱：见问题 3（建议「是」）** |
| 医疗与健康 | 医疗信息、健康话题：不常见 |
| 性与裸露 | 成人或暗示主题、性内容或裸露：不常见。**露骨的性内容：无**（选了就不能上架；靠过滤和服务商拦截守住） |
| 暴力 | 卡通暴力、写实暴力、枪械：不常见。长时间血腥：无 |
| 运气类 | 赌博、模拟赌博、竞赛、战利品箱：无 |
| 提高分级 | **选 18+**（条款第 2 节要求 18 岁以上）；年龄说明网址填 `/terms` |

依据：苹果要求把 AI 助手和聊天功能会带出的内容算进频率 [A2]；Claude 的 iOS 版就是 18+，标「年龄确认」和上面这类「不常见」[C]。结果：所有店面 18+；澳大利亚、巴西、新加坡只有确认成年的人能下载 [A5]。

## 5. 商店页草稿（名字暂用 Haiyo）

字数已核：副标题 ≤ 30 字，宣传文字 ≤ 170 字，关键词 ≤ 100 字节（日文一个字 3 字节）、每个词 3 字以上、不写别家应用名 [M][G1]。不出现「测试版 / beta / 试用」，不写价格。

**日本語**
- 名前：Haiyo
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
  > ・あなたのAIを、ほかの人のAIと話させて、用事を相談させることもできます
  > ・パソコンで使っているAIツールをつなげば、スマホから話しかけられます
  > ・新しいメッセージは通知でお知らせ。写真はそのまま「写真」に保存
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
- Name: Haiyo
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
  > • Get notified of new messages, and save pictures straight to Photos
  >
  > Staying safe
  > • For adults 18 and over. You need an invite code to sign up
  > • Block anyone who bothers you. Report people, groups or messages; a person checks every report within 24 hours
  > • Before you start, we tell you what goes to which AI companies and ask for your OK
  > • Delete your account any time in Settings
  >
  > Note: the app is currently in Simplified Chinese.
- Keywords: ai chat,assistant,group chat,friends,agent,messenger,image generator,chatbot,ai helper

**两种语言共用**：支持网址 `https://{{正式站点}}/contact`（苹果要求能找到真实联系方式；运营者名字要先填上）；隐私政策网址 `https://{{正式站点}}/privacy`；营销网址可空。

## 6. 要主人定的三件事

1. **界面只有简体中文**（网页没有多语言，壳的语言只有 zh-Hans），商店页却是日文和英文。**建议**：第一版商店页照实写「画面は中国語（簡体字）」/「in Simplified Chinese」，再加一份简体中文商店页（成本几乎为零）；日文、英文界面等试用反馈再做。
2. **撤回 AI 许可以后会怎样**（5.1.1(ii) 必须有开关）。**建议**：设置 → 隐私里一个开关「让 Agent 读我的消息」。关掉以后：你叫不了 Agent；群里的 Agent 读不到、也记不住你之后说的话；打开就恢复。注册时这一项单独一步，写出公司名。
3. **恋爱、暧昧人设的 Agent 算不算允许**（年龄问卷的「约会与恋爱」：和用户恋爱或调情的虚拟伙伴）。**建议**：允许，但不许露骨（1.1.4 本来就禁止）；问卷答「是」。分级仍是 18+，只是商店页多一个标签；答「否」而被审核员做出一个这样的 Agent，就是分级不实。

## 出处（均于 2026-12-16 读取）

- [G1] 审核指南 https://developer.apple.com/app-store/review/guidelines/ ；2026-10-16 改版说明 https://developer.apple.com/news/?id=92th7e5i
- [G2] 2025-11-13 改版（5.1.2(i) 第三方 AI、4.7.2、4.7.5）https://developer.apple.com/news/?id=ey6d8onl
- [G4] 2026-10-16 未经同意的私密影像 https://developer.apple.com/news/?id=vvzx6cul
- [D] 删除账号 https://developer.apple.com/support/offering-account-deletion-in-your-app/
- [P] 隐私标签 https://developer.apple.com/app-store/app-privacy-details/
- [AA] 年龄保障 https://developer.apple.com/support/age-assurance/
- [A1] 分级定义 https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions ；设置分级 https://developer.apple.com/help/app-store-connect/manage-app-information/set-an-app-age-rating
- [A2] 2025-07-24 AI 助手和聊天要算进分级 https://developer.apple.com/news/?id=ks775ehf
- [A3] 2026-07-09 社交媒体问题 https://developer.apple.com/news?id=tlur8uvi
- [A4] 2026-11-02「约会与恋爱」「共享位置」，2027-01-12 前答完 https://developer.apple.com/news/?id=yxkh08us
- [A5] 2026-02-24 澳大利亚、巴西、新加坡的 18+ 下载 https://developer.apple.com/news/?id=f5zj08ey
- [T] TestFlight https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview 、…/invite-external-testers 、…/provide-test-information
- [M] 商店页字段限制 https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information
- [R1] 5.1.1(i)/5.1.2(i) 第三方 AI 拒信原文（2026-02）https://developer.apple.com/forums/thread/815109 ；审核员没看到同意页 https://developer.apple.com/forums/thread/820209
- [R2] 加了原生功能仍被 4.2 拒（2026-07）https://developer.apple.com/forums/thread/839550
- [C] 商店页：ChatGPT https://apps.apple.com/us/app/chatgpt/id6448311069 ；Claude https://apps.apple.com/us/app/claude-by-anthropic/id6473753684
