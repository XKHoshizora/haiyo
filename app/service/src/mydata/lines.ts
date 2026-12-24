import type { WireMessage } from "../messages/model.ts";
import type { SyncPrincipal } from "../messages/principals.ts";
import type { WireWhisper } from "../whispers/wire.ts";

/**
 * One line of a chat in the file of a person's own data (docs/design/2026-12-24-my-data.md): made from the message as the app sends it to
 * this very person (messages/read.ts), field by field — what is not named here is not in the file. The page and `data.json` are both
 * written from it.
 */
export interface Line {
  /** The message's number in its chat; a whisper has none. */
  n?: number;
  at: string;
  kind: "message" | "notice" | "removed" | "whisper";
  /** Whose words these are, as the person sees them; absent on a notice of the site. */
  who?: Who;
  mine?: true;
  /** What the app writes beside the name: 转述, 定时, 只有你能看到. */
  mark?: string;
  quote?: { who?: string; text: string };
  text: string;
  files?: Array<{ name: string; size: number }>;
  /** What the app shows folded or on a card. */
  more?: Array<{ label: string; text: string }>;
}

export interface Who {
  name: string;
  handle?: string;
}

/** Who somebody is to this person: by their own name for them, when they gave one. */
export const whoIs = (p: Pick<SyncPrincipal, "displayName" | "handle" | "remark" | "erased">): Who => ({ name: p.remark ?? p.displayName, ...(p.erased ? {} : { handle: p.handle }) });

/** The names of a page of messages (messages/principals.ts `principalsOf`), over those of the person's chats. */
export type Names = (id: string | null | undefined) => Who | undefined;

/** As the web says them (web/src/data/viewmodel.js, pages/Messages.jsx, pages/Whisper.jsx, data/errandCopy.js). */
export const LEFT = "已退出的成员";
const REMOVED = "已被管理员移除";
const RECALLED = "撤回了一条消息";
const ONLY_YOU = "只有你能看到";
const WHISPER_DONE: Readonly<Record<string, string>> = { accepted: "已告诉他们", told: "已告诉他们", telling: "正在告诉他们…", declined: "已忽略", expired: "已过期" };

type More = NonNullable<Line["more"]>;
type Notice = NonNullable<WireMessage["system"]>;

/** What a chat is, as far as the web asks it before it shows a notice. */
export interface Place {
  /** My own chat with my Agent. */
  own: boolean;
  /** A group that Agents began. */
  agentGroup: boolean;
  /** Whether Agent social is on here, and its groups. */
  social: boolean;
  groups: boolean;
  /** The thread of an errand to somebody's Agent, or to a person: there the errand's own messages stand among others. */
  errand?: "agent" | "person";
}

/** Whether what `m` says is passed on and not said: the app draws such words as they were written, and nobody in them. */
const relayed = (m: WireMessage, me: string, at: Place): boolean =>
  m.report === true || (m.senderId !== me && (at.errand === "agent" || (at.errand === "person" && (m.errandReplyOf ?? m.errand) !== undefined)));

const anywhere = (): boolean => true;
const inAgentGroup = (at: Place): boolean => at.agentGroup;
const forTheOwner = (at: Place): boolean => at.own && at.groups;
const onMyCard = (at: Place, n: Notice): boolean => at.own && Boolean(n.card);
/**
 * The notices the app shows, and where: the web's `noticeText` (web/src/data/viewmodel.js), which tests/my-data.test.ts reads to see that
 * none is missing. Of an event that is not here the app shows nothing.
 */
export const NOTICES: Readonly<Record<string, (at: Place, n: Notice) => boolean>> = {
  group_created: anywhere,
  member_joined: anywhere,
  // (It stands over the chat; as a line only where it names the company behind an external Agent.)
  social_opened: (_, n) => Boolean(n.external),
  external_processor: anywhere,
  member_left: anywhere,
  member_removed: anywhere,
  group_renamed: anywhere,
  friendship_ended: anywhere,
  friendship_restored: anywhere,
  // (Sent to whoever did it alone: messages/read.ts.)
  blocked: anywhere,
  unblocked: anywhere,
  // (Put away, it is gone: pages/MemoryChip.jsx.)
  memory_changed: (at, n) => at.own && Array.isArray(n.lines) && n.status !== "discarded",
  topic_reset: anywhere,
  agent_chain_paused: anywhere,
  agents_halted: anywhere,
  agent_budget_reached: anywhere,
  others_limit_reached: anywhere,
  learned_week: onMyCard,
  persona_fact: (at, n) => at.social && onMyCard(at, n),
  errand: onMyCard,
  errand_vault: onMyCard,
  errand_received: (at, n) => onMyCard(at, n) && ["open", "done", "ended"].includes(wordsAt(n.card, "state") ?? ""),
  errand_line: onMyCard,
  agent_pulled: anywhere,
  friend_paused: inAgentGroup,
  friend_resumed: inAgentGroup,
  friend_idle: inAgentGroup,
  agent_group_fused: inAgentGroup,
  friend_share_reached: forTheOwner,
  group_line_withheld: forTheOwner,
  agent_quieted: anywhere,
};

/** `value`'s text under `key`, when it has one. */
function wordsAt(value: unknown, key: string): string | null {
  const v = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof v === "string" && v !== "" ? v : null;
}
const listAt = (value: unknown, key: string): unknown[] => {
  const v = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return Array.isArray(v) ? v : [];
};
const strings = (list: unknown[]): string[] => list.filter((x): x is string => typeof x === "string" && x !== "");
const block = (label: string, lines: ReadonlyArray<string | null>): More => {
  const text = lines.filter((x) => x !== null).join("\n");
  return text === "" ? [] : [{ label, text }];
};

/** `text` with the people and Agents it mentions called as they are now; one the reader does not know stays as it was written. */
function calledNow(text: string, mentions: WireMessage["mentions"], names: Names): string {
  let out = "";
  let at = 0;
  for (const { id, start, length } of mentions ?? []) {
    const now = names(id);
    if (now === undefined || start < at || start + length > text.length || text[start] !== "@") continue;
    out += `${text.slice(at, start)}@${now.name}`;
    at = start + length;
  }
  return out + text.slice(at);
}

/** A suggestion for the notes that ran out unanswered (its lines still say what would be done: memory/lines.ts). The app says that alone. */
const ranOut = (n: Notice): boolean =>
  n.event === "memory_changed" && n.status === "expired" && (n.unlock === true || strings(listAt(n, "lines")).some((l) => /^要(?:记住|改成|忘掉|锁进保险箱|合并成|拆成)：/.test(l)));

/** What a notice shows besides its sentence: an errand's card, what was written to the notes, what a week taught. */
function onCard(system: Notice): More {
  const { card, lines, notKept } = system as Record<string, unknown>;
  const notes = listAt(card, "notes").map((n) => wordsAt(n, "text"));
  switch (system.event) {
    case "errand":
      return [...block("要说的话", [wordsAt(card, "opening")]), ...block("补充的话", [wordsAt((card as { supplement?: unknown } | undefined)?.supplement, "text")]), ...block("用到的记忆", notes)];
    case "errand_vault":
      return block("保险箱里的", notes);
    case "memory_changed":
      return [...block(system.status === "undone" ? "记忆的改动（已撤销）" : "记忆的改动", strings(Array.isArray(lines) ? lines : [])), ...block("没有做到的", (Array.isArray(notKept) ? notKept : []).map((n) => wordsAt(n, "text")))];
    case "learned_week":
      return block("记着的", listAt(card, "items").map((i) => wordsAt(i, "text")));
    case "persona_fact":
      return block("人设里的一句", [wordsAt(card, "sentence")]);
    default:
      return [];
  }
}

/** A question with its choices, as its card shows them to this person. */
function onChoice(card: NonNullable<WireMessage["card"]>, text: string): More {
  const picked = new Set([...(card.selected === null ? [] : [card.selected]), ...(card.picks ?? [])]);
  const options = card.options.map((o, i) => {
    const voters = (card.voters ?? []).filter((v) => v.options.includes(i)).map((v) => v.name);
    const count = card.counts?.[i];
    return `${picked.has(i) ? "✓" : "○"} ${o}${count === undefined ? "" : `（${count} 人${voters.length > 0 ? `：${voters.join("、")}` : ""}）`}`;
  });
  return block("选项", [text.includes(card.question) ? null : card.question, ...options]);
}

function quoted(replyTo: NonNullable<WireMessage["replyTo"]>, names: Names): Line["quote"] {
  if (!replyTo.visible) return { text: replyTo.recalled ? "引用的消息已撤回" : "引用的消息不在你的可见范围内" };
  const files = [...(replyTo.attachmentName === undefined ? [] : [replyTo.attachmentCount === undefined ? replyTo.attachmentName : `${replyTo.attachmentName} 等 ${replyTo.attachmentCount} 个文件`]), ...(replyTo.fileNames ?? [])];
  return { who: names(replyTo.senderId)?.name ?? LEFT, text: [calledNow(replyTo.text, replyTo.report ? [] : replyTo.mentions, names), ...files].filter((x) => x !== "").join("\n") };
}

/** `m`, as the app sends it to the person `me`, as a line of the chat `at`; null for a notice the app shows nothing of. */
export function lineOf(m: WireMessage, me: string, names: Names, at: Place): Line | null {
  const base = { n: m.seq, at: m.createdAt };
  const mine = m.senderId === me ? { mine: true as const } : {};
  const who = names(m.senderId) ?? { name: LEFT };
  if (m.removed) return { ...base, kind: "removed", text: m.recalled ? `${m.senderId === me ? "你" : who.name}${RECALLED}` : REMOVED };
  if (m.system) {
    if (!NOTICES[m.system.event]?.(at, m.system)) return null;
    if (ranOut(m.system)) return { ...base, kind: "notice", text: "已过期" };
    const more = onCard(m.system);
    // The Agent's own words, in a bubble of its own in the app; they stand in the card, not in the message.
    if (m.system.event === "learned_week") {
      const text = wordsAt(m.system.card, "text") ?? "";
      return text === "" && more.length === 0 ? null : { ...base, kind: "message", who: names(wordsAt(m.system, "actorId")) ?? who, text, ...(more.length > 0 ? { more } : {}) };
    }
    const text = m.text ?? "";
    return text === "" && more.length === 0 ? null : { ...base, kind: "notice", text, ...(more.length > 0 ? { more } : {}) };
  }
  // An album's `text` ends with a hint for old clients; its caption is what was written.
  const text = m.tap?.label ?? calledNow(m.caption ?? m.text ?? "", relayed(m, me, at) ? [] : m.mentions, names);
  const files = [...(m.attachments ?? (m.attachment ? [m.attachment] : [])), ...(m.files ?? [])].map(({ name, size }) => ({ name, size }));
  const p = m.proposal;
  const more: More = [
    ...block("思考过程", [m.reasoning ?? null]),
    ...(m.card ? onChoice(m.card, text) : []),
    ...(p
      ? [
          ...block("人设草稿", [p.persona]),
          ...block("简介", [p.intro ?? null]),
          ...block("擅长领域", [p.field ?? null]),
          ...block("怎么称呼你", [p.appellation ?? null]),
          ...block("关于你", p.about ?? []),
        ]
      : []),
    ...block("来源", (m.webSources ?? []).map((s) => `${s.n}. ${s.title} ${s.url}`)),
  ];
  const mark = m.report ? "转述" : m.timed ? "定时" : undefined;
  return {
    ...base,
    kind: "message",
    who,
    ...mine,
    ...(mark ? { mark } : {}),
    ...(m.replyTo ? { quote: quoted(m.replyTo, names)! } : {}),
    text,
    ...(files.length > 0 ? { files } : {}),
    ...(more.length > 0 ? { more } : {}),
  };
}

/** A whisper as the app shows it to its owner: open, or one that only tells, with its words; an answered one as what became of it. */
export function whisperLine(w: WireWhisper, names: Names): Line {
  const done = w.status !== "open" && w.actions.length > 0;
  const hits = done ? [] : listAt(w.detail, "hits").map((h) => [[wordsAt(h, "where"), wordsAt(h, "who"), wordsAt(h, "when")].filter((x) => x !== null).join(" · "), wordsAt(h, "text") ?? ""].join("\n"));
  const more = block("在别处查到的", hits);
  return {
    at: w.createdAt,
    kind: "whisper",
    who: names(w.agentId) ?? { name: LEFT },
    mark: ONLY_YOU,
    text: done ? (WHISPER_DONE[w.status] ?? WHISPER_DONE.expired!) : w.text,
    ...(more.length > 0 ? { more } : {}),
  };
}
