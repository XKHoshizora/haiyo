import { ruleWords, wallOf, type Rule } from "../agents/timers/when.ts";
import { escapeHtml } from "../auth/mail-html.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { UNOPENED_MARK } from "../words/lock.ts";
import type { Chat, Facts } from "./facts.ts";
import { REMOVED, type Line, type Who } from "./lines.ts";

/**
 * The pages of a person's own data (docs/design/2026-12-24-my-data.md): plain HTML that opens anywhere, without a network and without a
 * script. Everything somebody wrote goes through `esc`, and becomes neither an address nor a file's name; the only links are ours, from
 * page to page.
 */

/** A text as a reader is shown it: without the sign the service puts behind words that did not open. */
export const plain = (text: string): string => text.replaceAll(UNOPENED_MARK, "");
const esc = (text: string): string => escapeHtml(plain(text));

export const FIRST_PAGE = "打开我.html";
export const ABOUT_PAGE = "关于我的记忆.html";
const numbered = (i: number, digits: number): string => String(i + 1).padStart(digits, "0");
export const agentPage = (i: number): string => `Agent/${numbered(i, 2)}.html`;
export const chatPage = (i: number): string => `聊天/${numbered(i, 3)}.html`;

const CSS = `
:root{color-scheme:light dark;--ground:#f6f5f2;--card:#fff;--mine:#dcefe0;--ink:#1f2421;--soft:#6a716c;--line:#e2e0da}
@media (prefers-color-scheme:dark){:root{--ground:#161917;--card:#212623;--mine:#24452f;--ink:#e9ece9;--soft:#9aa39d;--line:#343b37}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--ink);font:16px/1.65 system-ui,-apple-system,"PingFang SC","Hiragino Sans","Microsoft YaHei","Noto Sans CJK SC",sans-serif;overflow-wrap:anywhere}
main{max-width:44rem;margin:0 auto;padding:1.5rem 1rem 4rem}
a{color:inherit;text-underline-offset:.2em}
h1{font-size:1.5rem;line-height:1.35;margin:.5rem 0}
h2{font-size:1.1rem;margin:2rem 0 .5rem}
h3{font-size:1rem;margin:1.25rem 0 .25rem}
p{margin:.35rem 0}
.soft{color:var(--soft);font-size:.875rem}
.pre{white-space:pre-wrap}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:.75rem 1rem;margin:.5rem 0}
ul.list{list-style:none;padding:0;margin:.5rem 0;background:var(--card);border:1px solid var(--line);border-radius:12px}
ul.list>li{padding:.6rem 1rem;border-top:1px solid var(--line)}
ul.list>li:first-child{border-top:0}
dl{display:grid;grid-template-columns:minmax(7rem,max-content) 1fr;gap:.35rem 1rem;margin:0}
dt{color:var(--soft)}
dd{margin:0;white-space:pre-wrap}
.tag{display:inline-block;border:1px solid var(--line);border-radius:6px;padding:0 .4em;font-size:.8rem;color:var(--soft)}
.day{text-align:center;color:var(--soft);font-size:.875rem;font-weight:400;margin:1.75rem 0 .75rem}
.m{margin:.9rem 0;max-width:88%;content-visibility:auto;contain-intrinsic-size:auto 5rem}
.m.mine{margin-left:auto;text-align:right}
.m .b{display:inline-block;text-align:left;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:.5rem .8rem;max-width:100%;white-space:pre-wrap}
.m.mine .b{background:var(--mine)}
.m.whisper .b{border-style:dashed}
.m blockquote{margin:0 0 .4rem;padding:0 0 0 .6rem;border-left:3px solid var(--line);color:var(--soft);font-size:.9rem}
.m .file{display:block;font-size:.925rem}
.m details,.n details{margin-top:.4rem;font-size:.9rem;text-align:left;white-space:pre-wrap}
summary{cursor:pointer;color:var(--soft)}
.n{text-align:center;color:var(--soft);font-size:.875rem;margin:.9rem auto;max-width:92%;white-space:pre-wrap}
@media print{.m{content-visibility:visible}}
`;

/** A page up to its content. `up`: the way back to the first page, from a page that is not it. */
const head = (title: string, up: string | null): string =>
  `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
${up === null ? "" : `<p class="soft"><a href="${up}${encodeURI(FIRST_PAGE)}">返回</a></p>\n`}<h1><bdi>${esc(title)}</bdi></h1>
`;
export const FOOT = "</main>\n</body>\n</html>\n";

const link = (page: string, words: string): string => `<a href="${encodeURI(page)}"><bdi>${esc(words)}</bdi></a>`;
const soft = (words: string): string => `<p class="soft">${words}</p>\n`;
const handle = (h: string | undefined): string => (h ? ` <span class="soft"><bdi>@${esc(h)}</bdi></span>` : "");
const tag = (words: string): string => ` <span class="tag">${esc(words)}</span>`;
const who = (w: Who & { ownName?: string }): string => `<bdi>${esc(w.name)}</bdi>${w.ownName === undefined ? "" : ` <span class="soft">（<bdi>${esc(w.ownName)}</bdi>）</span>`}${handle(w.handle)}`;
const list = (items: readonly string[]): string => `<ul class="list">\n${items.map((i) => `<li>${i}</li>\n`).join("")}</ul>\n`;
/** A heading with its list; nothing at all while there is nothing in it. */
const part = (title: string, items: readonly string[]): string => (items.length === 0 ? "" : `<h2>${esc(title)}</h2>\n${list(items)}`);
const rows = (pairs: ReadonlyArray<readonly [string, string | null | undefined]>): string =>
  `<dl class="card">\n${pairs
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v!)}</dd>\n`)
    .join("")}</dl>\n`;
const said = (title: string, text: string): string => (text === "" ? "" : `<h2>${esc(title)}</h2>\n<div class="card pre">${esc(text)}</div>\n`);

const pad = (n: number): string => String(n).padStart(2, "0");
/** Moments on the person's own clock. */
export function clockOf(zone: string) {
  const wall = (iso: string) => wallOf(Date.parse(iso), zone);
  const day = (iso: string): string => {
    const w = wall(iso);
    return `${w.y}年${w.m}月${w.d}日 周${"一二三四五六日"[w.weekday - 1]}`;
  };
  const time = (iso: string): string => {
    const w = wall(iso);
    return `${w.h}:${pad(w.mi)}`;
  };
  return { zone, day, time, date: (iso: string): string => day(iso).split(" ")[0]!, moment: (iso: string): string => `${day(iso).split(" ")[0]} ${time(iso)}` };
}
type Clock = ReturnType<typeof clockOf>;
/** The person's day as a file's name has it: `2026-12-24`. */
export const dayName = (at: Date, zone: string): string => {
  const w = wallOf(at.getTime(), zone);
  return `${w.y}-${pad(w.m)}-${pad(w.d)}`;
};

// ── What the app calls things (web/src/pages/Settings.jsx, AgentForm.jsx, AgentOthers.jsx, Timers.jsx)
const NEW_NOTES: Readonly<Record<string, string>> = { auto: "自动判断要不要进保险箱", vault: "全部进保险箱", open: "全部不进保险箱" };
const NOTIFICATIONS: Readonly<Record<string, string>> = { full: "谁发的，和消息内容", sender: "只显示是谁发的", none: "只提示有新消息" };
const REPLIES: Readonly<Record<string, string>> = { always: "收到消息时回复", mention: "仅在我点名时回复" };
const IN_GROUPS: Readonly<Record<string, string>> = { members: "所有群成员", owner: "仅我" };
const MAY_BE_ADDED: Readonly<Record<string, string>> = { ask: "需要我同意", contacts: "我的好友可以直接添加", none: "不让别人添加" };
const TIMER: Readonly<Record<string, string>> = { on: "开着", paused: "暂停了", stopped: "已停掉", done: "已结束" };
const SPENT_ON: Readonly<Record<string, string>> = { reply: "回复", draft: "写人设", memory: "整理记忆", web: "联网搜索", picture: "画图" };
const CHAT_KIND: Readonly<Record<Chat["kind"], string>> = { person: "和朋友", group: "群", agent: "和我的 Agent", agents: "Agent 之间，或和别人的 Agent" };
const onOff = (on: boolean): string => (on ? "开" : "关");

function languageName(code: string | null): string {
  if (code === null) return "自动";
  try {
    return new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** A friend request: who, the sentence sent with it, and when. */
const asked = (r: Facts["requests"]["received"][number], clock: Clock): string =>
  `${who(r)}${r.lapsed ? tag("已过期") : ""}${r.note === undefined ? "" : `<br><bdi>${esc(r.note)}</bdi>`}<br><span class="soft">${clock.moment(r.at)}</span>`;

export function firstPage(f: Facts, chats: readonly Chat[], clock: Clock): string {
  const { me, settings: s, points: p } = f;
  return [
    head(`${me.name}在 ${PRODUCT_NAME} 的数据`, null),
    soft(`${clock.moment(f.made)} 下载。这些页不用联网就能看，时间按 ${clock.zone} 时区写。`),
    soft("里面是你下载那一刻在应用里看得到的内容。聊天里的图片和文件只列了名字，要保存的话，在应用里一个一个点开保存。"),
    soft("点下面的名字没有反应的话，先把整个压缩包解开，再打开这一页。"),
    chats.length === 0
      ? ""
      : `<h2>聊天</h2>\n${list(chats.map((c, i) => `${link(chatPage(i), c.title)}${tag(CHAT_KIND[c.kind])}<br><span class="soft">${c.last === null ? "还没有说过什么" : `最近一次 ${clock.moment(c.last)}`}</span>`))}`,
    part("我的 Agent", f.agents.map((a, i) => `${link(agentPage(i), a.name)}${handle(a.handle)}${a.deleted ? tag("已删除") : ""}`)),
    `<h2>记忆</h2>\n${list([`${link(ABOUT_PAGE, "关于我的记忆")}<br><span class="soft">${f.notesAboutYou.length} 条${f.mayBeTold.length > 0 ? `，另有 ${f.mayBeTold.length} 条“可以告诉谁”` : ""}</span>`])}`,
    `<h2>我的资料</h2>\n${rows([["昵称", me.name], ["账号名", `@${me.handle}`], ["登录邮箱", me.email]])}`,
    `<h2>我的设置</h2>\n${rows([
      ["通知里显示什么", NOTIFICATIONS[s.notifications] ?? s.notifications],
      ["新记下的内容", NEW_NOTES[s.newNotes] ?? s.newNotes],
      ["每天整理一次记忆", onOff(s.tidiesNotesDaily)],
      ["记忆用的语言", languageName(s.notesLanguage)],
      ["整理记忆的模型", s.notesModel ?? "站点默认"],
    ])}`,
    part("好友", f.friends.map(who)),
    part("收到的好友申请", f.requests.received.map((r) => asked(r, clock))),
    part("发出的好友申请", f.requests.sent.map((r) => asked(r, clock))),
    part("我拉黑的", f.blocked.map(who)),
    `<h2>点数</h2>\n${rows([
      ["余额", `${p.balance} 点`],
      ["今日免费额度", `用了 ${p.freeToday.used} 点，共 ${p.freeToday.allowance} 点`],
      ["今日记忆额度", `用了 ${p.notesToday.used} 点，共 ${p.notesToday.allowance} 点`],
    ])}`,
    p.lastSevenDays.length === 0
      ? ""
      : `<h3>最近 7 天</h3>\n${list(
          p.lastSevenDays.map((r) => {
            const times = "replies" in r ? (r.for === "reply" ? `${r.replies} 次` : "") : `${r.times} 次`;
            return `${esc([r.agent, SPENT_ON[r.for], times].filter(Boolean).join(" · "))}<br><span class="soft">${esc(`${"model" in r ? `${r.model} · ` : ""}${r.points} 点${"paidBy" in r ? "，由站点承担" : ""}`)}</span>`;
          }),
        )}`,
    part("我的模型服务", f.modelServices.map((m) => `<bdi>${esc(m.name)}</bdi><br><span class="soft">填过密钥。密钥不写在这里。</span>`)),
    soft("data.json 是给程序读的一份。"),
    FOOT,
  ].join("");
}

const note = (n: Facts["notesAboutYou"][number], clock: Clock): string =>
  `<span class="pre">${esc(n.text)}</span>${n.vault ? tag("保险箱") : ""}${n.toldTo === undefined ? "" : tag(`可以告诉 ${n.toldTo.join("、")}`)}<br><span class="soft">${n.from === undefined ? "" : `<bdi>${esc(n.from)}</bdi> · `}${clock.date(n.at)}</span>`;

export function aboutPage(f: Facts, clock: Clock): string {
  return [
    head("关于我的记忆", ""),
    soft(`我的 Agent 记着的、关于我的事。标着“保险箱”的，只在我和 Agent 单独聊时用；一条记忆最初产生的那个群里仍会用到。${f.notesAboutYou.some((n) => n.toldTo) ? "标着“可以告诉”的，那个人来问时也会说。" : ""}`),
    f.notesAboutYou.length === 0 ? soft("还没有记下什么。") : list(f.notesAboutYou.map((n) => note(n, clock))),
    part("可以告诉谁", f.mayBeTold.map((p) => `可以告诉 ${who(p.who)}<br><span class="pre">${esc(p.matter)}</span><br><span class="soft">我的原话：<span class="pre">${esc(p.words)}</span> · ${clock.date(p.at)}</span>`)),
    FOOT,
  ].join("");
}

/** When a reminder comes, as its line in the app says it. */
function ruleText(rule: Facts["agents"][number]["reminders"][number]["rule"], clock: Clock): string {
  if (rule.repeat !== "once") return ruleWords(rule as Rule, clock.zone);
  return `${"date" in rule && rule.date ? `${rule.date} ` : ""}${rule.time}`;
}

export function agentPageOf(a: Facts["agents"][number], clock: Clock): string {
  const s = a.settings;
  return [
    head(a.name, "../"),
    a.deleted ? soft("这个 Agent 已经删除，留下的是还没有清掉的内容。") : "",
    rows([
      ["账号名", `@${a.handle}`],
      ["来自", a.external],
      ["擅长领域", a.field],
      ["简介", a.intro],
      ["怎么称呼我", a.callsYou],
      ["创建于", clock.date(a.made)],
    ]),
    said("人设", a.persona),
    part("自述", a.ofItself.map((l) => `<span class="pre">${esc(l.text)}</span>${l.yours ? tag("我写的") : ""}`)),
    said("形象的描述", a.look),
    `<h2>设置</h2>\n${rows([
      ["回答用的模型", s.model],
      ["私聊回复方式", REPLIES[s.replies] ?? s.replies],
      [`群里谁可以叫${a.name}`, IN_GROUPS[s.inGroups] ?? s.inGroups],
      ["主动参与群聊", onOff(s.joinsIn)],
      ["记忆", onOff(s.memory)],
      ["先问我再记", onOff(s.asksBeforeNoting)],
      ["使用共用的“关于我”", onOff(s.sharesNotesAboutYou)],
      ["群里没找到时悄悄告诉我", onOff(s.whispersWhatItFindsElsewhere)],
      [`谁可以添加${a.name}`, "mayBeAdded" in s && s.mayBeAdded ? (MAY_BE_ADDED[s.mayBeAdded] ?? s.mayBeAdded) : null],
    ])}`,
    part("对别人的称呼", a.callsOthers.map((c) => `${who({ name: c.who, ...(c.handle === undefined ? {} : { handle: c.handle }) })}：${esc(c.as)}`)),
    part(`${a.name}自己的记忆`, a.notes.map((n) => note(n, clock))),
    part(`${a.name}听说的`, a.heard.map((h) => `<span class="pre">${esc(h.text)}</span><br><span class="soft">${who({ name: h.who, ...(h.handle === undefined ? {} : { handle: h.handle }) })}${h.group === undefined ? "" : ` · <bdi>${esc(h.group)}</bdi>`} · ${clock.date(h.at)}</span>`)),
    part(`${a.name}最近学到的`, a.learned.map((l) => `<span class="pre">${esc(l.text)}</span>${l.vault ? tag("保险箱") : ""}<br><span class="soft">${clock.date(l.at)}</span>`)),
    part("怎么跟我说话", a.waysOfSpeaking.map((m) => `<span class="pre">${esc(m.text)}</span>${m.inUse ? "" : tag("还在留意")}${m.said.map((x) => `<br><span class="soft">我说过：${esc(x)}</span>`).join("")}`)),
    part("提醒", a.reminders.map((t) => `<span class="pre">${esc(t.what)}</span>${tag(TIMER[t.state] ?? t.state)}<br><span class="soft">${esc(ruleText(t.rule, clock))}${t.where === undefined ? "" : ` · <bdi>${esc(t.where)}</bdi>`}${t.next === null || t.rule.repeat === "once" ? "" : ` · 下一次 ${clock.moment(t.next)}`}</span>`)),
    part(`${a.name}的 Agent 好友`, a.friends.map((x) => `${who(x)}<br><span class="soft"><bdi>${esc(x.owner)}</bdi>的 Agent · ${clock.date(x.since)}</span>`)),
    part(`添加了${a.name}的人`, a.contacts.map((x) => `${who(x)}${x.state === "requested" ? tag("等我同意") : ""}<br><span class="soft">${clock.date(x.since)}</span>`)),
    FOOT,
  ].join("");
}

export const chatHead = (c: Chat): string =>
  `${head(c.title, "../")}${soft(esc(CHAT_KIND[c.kind]))}${c.members.length > 2 ? soft(`${c.members.length} 个成员：${c.members.map((m) => `<bdi>${esc(m.name)}</bdi>`).join("、")}`) : ""}`;
export const NOTHING_SAID = soft("还没有说过什么。");
export const chatGone = soft("你已经不在这个聊天里了，后面的没有写进来。");
export const dayLine = (words: string): string => `<h2 class="day">${words}</h2>\n`;

/** A file's size as the app says it. */
function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [n, unit] = bytes < 1024 * 1024 ? [bytes / 1024, "KB"] : [bytes / (1024 * 1024), "MB"];
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${unit}`;
}

const folded = (more: Line["more"]): string => (more ?? []).map((m) => `<details><summary>${esc(m.label)}</summary>${esc(m.text)}</details>`).join("");

export function lineHtml(l: Line, clock: Clock): string {
  if (l.kind === "notice" || l.kind === "removed") return `<div class="n">${esc(l.text)} <time>${clock.time(l.at)}</time>${folded(l.more)}</div>\n`;
  const quote = l.quote === undefined ? "" : `<blockquote>${l.quote.who === undefined ? "" : `<bdi>${esc(l.quote.who)}</bdi>：`}${esc(l.quote.text)}</blockquote>`;
  const files = (l.files ?? []).map((f) => ("removed" in f ? `<span class="file">${REMOVED}</span>` : `<span class="file">文件：<bdi>${esc(f.name)}</bdi>（${sizeWords(f.size)}）</span>`)).join("");
  return `<div class="m${l.mine ? " mine" : ""}${l.kind === "whisper" ? " whisper" : ""}"><p class="soft"><bdi>${esc(l.who?.name ?? "")}</bdi> <time>${clock.time(l.at)}</time>${l.mark === undefined ? "" : tag(l.mark)}</p><div class="b" dir="auto">${quote}${esc(l.text)}${files}</div>${folded(l.more)}</div>\n`;
}
