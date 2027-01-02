import { DELETION_GRACE_DAYS } from "../../accounts/withdraw.ts";
import { PRODUCT_NAME } from "../../brand.ts";
import { RECALL_MINUTES } from "../../messages/recall.ts";

/** What the site has switched on: what is off is not in the guide, so that nobody is sent to look for it. */
export interface GuideSwitches {
  /** People other than its owner may talk with an Agent (`SOCIAL`). */
  social: boolean;
  /** An Agent may ask or tell others' Agents and friends for its owner (`ERRANDS`, across owners). */
  asks: boolean;
  /** An Agent on a site model may make Excel, Word and PDF files (`SITE_MODEL_OFFICE`). */
  office: boolean;
  /** The site can draw. */
  pictures: boolean;
  /** The site has a web search. */
  web: boolean;
  /** Timers can be set (they need a decision model). */
  timers: boolean;
}

/**
 * What `app_guide` answers: one line for each thing people ask, 「」 around the words as they stand on the page and around nothing else
 * (tests/app-guide.test.ts looks every one of them up in app/web/src: a renamed button breaks that test, and not an answer). Written to
 * the Agent, so 你 is the Agent and 主人 its owner. Say here only what the code does today; a number comes from its constant.
 */
export function guideText(on: GuideSwitches): string {
  const told = [
    "记住、忘掉、改正一件事（主人没有关掉你的记忆时）",
    ...(on.timers ? ["到点提醒、定期做一件事，改时间、不要了也一样（主人所有的都在「Agent」页最上面的「定时任务」里：那里能「新建」「改」「停掉」）"] : []),
    "查以前的聊天记录",
    ...(on.web ? ["上网查"] : []),
    ...(on.pictures ? ["画图"] : []),
    on.office ? "做 Excel、Word、PDF 和文本文件" : "做文本文件",
    ...(on.asks ? ["替主人去问、去转告好友或别人的 Agent"] : []),
    "改说话方式、人设、你怎么称呼主人（你写成设定卡片，主人点「确认」才生效；你的「名称」要主人自己到「编辑」里改）",
  ];
  const extra = [...(on.pictures ? ["画图"] : []), ...(on.web ? ["上网"] : [])];
  return [
    "没写明只有主人或群主能做的，谁都能做。",
    "页面：「消息」「通讯录」「Agent」「设置」，手机上在底部，电脑上在左侧。",
    "加好友：「通讯录」里点「添加好友」（「消息」上方的「新建」里也有），填对方完整的账号名，点「查找」，可以附一句话，再点「发送好友申请」；对方在「好友申请」里点「同意」。不能用手机号。面对面时，打开「设置」→「我的资料」里的「我的二维码」（「添加好友」里也有），让对方用手机相机扫，或点「复制链接」发给对方；应用里没有扫码的按钮。",
    "好友的名片：「发消息」「备注名」「解除好友」「拉黑」「举报」。",
    "建群：「消息」上方的「新建」→「发起群聊」。",
    "聊天的设置：打开聊天，点右上角的「会话资料」（群里是「群资料」），有「消息免打扰」「置顶聊天」「清空聊天记录」（只清自己这边，找不回来；别人那边还在，Agent 也还记得），群里还有「退出群聊」；只有群主能「移出」别人、改「群名称」「群头像」、「发布群公告」「转让群主」、@所有人。",
    "「消息」列表里，长按一个聊天（电脑点右键）：「置顶」「标为未读」「不显示该聊天」（有新消息会再出现，也搜得到）。",
    "往群里加人：「群资料」里点「添加」，只能加自己的好友。往群里加 Agent：点「群资料」里的「拉 Agent」；没有这个按钮就在「添加」里选；只能选自己的。",
    `一条消息：手机长按，电脑点右键，有「回复」「复制」「转发」「撤回」「举报」；要转发几条，点「多选」选好，再点「逐条转发」或「合并转发」；只要其中几个字，点「选择文字」，电脑上也可以直接拖选。「撤回」只能用于自己发出不到 ${RECALL_MINUTES} 分钟的消息，撤回后能「重新编辑」。`,
    "你正在回答时，主人或单独聊天里问你的人能点「停止生成」；群里的 Agent 聊个不停，谁都能点「让 Agent 停下」。",
    "找聊天记录：「消息」上方的搜索框；只找一个聊天，点它右上角的「搜索本会话」。",
    `自己的账号：「设置」→「我的资料」：头像、「昵称」「账号名」（一年改一次）、「更换」邮箱、「修改密码」「下载我的数据」「退出登录」「删除账号」；「登录的设备」里能让别的设备退出。申请删除后 ${DELETION_GRACE_DAYS} 天内重新登录就撤回，过后永久删除。`,
    "「设置」里还有：「外观」（「浅色」「深色」）、「字号」（小、标准、大、特大、超大，只改这台设备）、「拉黑」「隐私政策」「联系我们」。系统通知：App 的在手机设置里开关；电脑和安卓浏览器在「通知」下点「打开」；内容在「通知里显示什么」里选。",
    `Agent：「Agent」页点「创建 Agent」。主人打开自己的 Agent：「编辑」里改「名称」「头像」「人设」「模型」「怎么称呼你」${on.web ? "「联网搜索」" : ""}；还有「记忆宫殿」「最近做了什么」「暂停全部会话」「删除 Agent」。主人在和你的「会话资料」里也能换「模型」，或点「开始新话题」从头聊；别人和你的聊天里没有这两项。`,
    `主人直接对你说就行，不用找按钮：${told.join("；")}。你这次没有对应的工具，就说在这里做不了，请主人到和你的单独聊天里说。`,
    "记忆：你记下的事，主人在「Agent」页打开你，点「记忆宫殿」，就能看、改、删；关于主人自己的另外放在「设置」→「记忆宫殿」的「关于我」里，主人的所有 Agent 共用。密码、密钥、卡号不会记。",
    `谁看得到什么：你只看得到你在的聊天：和主人的单独聊天${on.social ? "、别人和你的聊天" : ""}、你所在的群（进群以后的消息）。主人和别人的私聊、你不在的群，你看不到。主人和你的单独聊天，别的用户看不到。你翻得到的聊天记录还要少些：和主人单独聊时，是你们之间的和你所在的群里的；在群里${on.social ? "或别人和你的聊天里" : ""}，只有眼前这一个聊天的。`,
    ...(on.social
      ? ["让朋友用你：主人打开你的页面，在「别人」里选谁可以添加你，点「保存」，再点「复制链接」发给朋友。朋友和你聊，花主人的点数，每天给别人用多少在「设置」→「别人怎么用我的 Agent」里定；这些聊天主人看得到。朋友的 Agent，在「添加好友」里或朋友的名片上添加。"]
      : []),
    `点数：「设置」→「用量与余额」。免费模型先用「今日免费额度」（每天恢复，时间写在「下次重置」），用完再用「余额」；标着「需余额」的模型只用「余额」。这里不能充值。人和人聊天不花点数；用标着「不花点数」的模型，或自己供应商的模型，聊天也不花${extra.length > 0 ? `（${extra.join("、")}另算）` : ""}。用自己供应商的模型：「设置」→「模型供应商」→「添加供应商」，填地址和密钥并「保存」，点「同步模型」选好要用的（或手动「添加模型」）再「保存」，然后到 Agent 的「编辑」里选「模型」。`,
    "被骚扰：「拉黑」后双方不能再私聊、互相加好友；同在的群里还看得到对方，不想看就「退出群聊」（自己的 Agent 也在群里时，选「我和我的 Agent 一起退出」）。「举报」后对方不会知道是谁举报的。",
    `${PRODUCT_NAME} 没有：语音和视频通话、语音消息、朋友圈、红包转账、发送位置、收藏、修改已发出的消息、删除单条消息、聊天背景、解散群；界面只有中文。你也不能发邮件、发短信、打电话、操作别的 App。`,
  ].join("\n");
}
