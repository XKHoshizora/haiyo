import type { WireMessage } from "../messages/model.ts";
import type { SyncPrincipal } from "../messages/principals.ts";
import type { WireWhisper } from "../whispers/wire.ts";

/**
 * One line of a chat in the file of a person's own data (docs/design/2026-12-24-my-data.md): made from the message as the app sends it to
 * this very person (messages/read.ts), field by field — what is not named here is not in the file. The page and `data.json` are both
 * written from it, so they cannot say different things.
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
const LEFT = "已退出的成员";
const REMOVED = "已被管理员移除";
const RECALLED = "撤回了一条消息";
const ONLY_YOU = "只有你能看到";
const WHISPER_DONE: Readonly<Record<string, string>> = { accepted: "已告诉他们", told: "已告诉他们", telling: "正在告诉他们…", declined: "已忽略", expired: "已过期" };

type More = NonNullable<Line["more"]>;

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

/** What a notice shows besides its sentence: an errand's card, what was written to the notes, what a week taught. */
function onCard(system: NonNullable<WireMessage["system"]>): More {
  const { card, lines, notKept } = system as Record<string, unknown>;
  const notes = listAt(card, "notes").map((n) => wordsAt(n, "text"));
  switch (system.event) {
    case "errand":
      return [...block("要说的话", [wordsAt(card, "opening")]), ...block("补充的话", [wordsAt((card as { supplement?: unknown } | undefined)?.supplement, "text")]), ...block("用到的记忆", notes)];
    case "errand_vault":
      return block("保险箱里的", notes);
    case "memory_changed":
      return [...block("记忆的改动", strings(Array.isArray(lines) ? lines : [])), ...block("没有做到的", (Array.isArray(notKept) ? notKept : []).map((n) => wordsAt(n, "text")))];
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
  return { who: names(replyTo.senderId)?.name ?? LEFT, text: [replyTo.text, ...files].filter((x) => x !== "").join("\n") };
}

/** `m`, as the app sends it to the person `me`, as a line; null for a notice the app shows nothing of. */
export function lineOf(m: WireMessage, me: string, names: Names): Line | null {
  const base = { n: m.seq, at: m.createdAt };
  const mine = m.senderId === me ? { mine: true as const } : {};
  const who = names(m.senderId) ?? { name: LEFT };
  if (m.removed) return { ...base, kind: "removed", text: m.recalled ? `${m.senderId === me ? "你" : who.name}${RECALLED}` : REMOVED };
  if (m.system) {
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
  const text = m.tap?.label ?? m.caption ?? m.text ?? "";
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
