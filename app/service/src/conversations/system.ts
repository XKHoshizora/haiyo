import type { Queryable, Tx } from "../db.ts";
import { insertMessage, type StoredMessage, type SystemEvent } from "../messages/model.ts";

const LISTED_NAMES = 10;

/**
 * When a friend share used up comes back, as the notice's stored sentence says it: the site's day begins again (a client that knows its
 * reader's zone says the hour from the event's `resetsAt` instead).
 */
export const FRIEND_SHARE_RESETS = "明天";

function idsIn(e: SystemEvent): string[] {
  const ids = [e.actorId];
  if ("principalId" in e) ids.push(e.principalId);
  if ("newCreatorId" in e && e.newCreatorId) ids.push(e.newCreatorId);
  if ("memberIds" in e) ids.push(...e.memberIds.slice(0, LISTED_NAMES));
  if ("agentId" in e) ids.push(e.agentId);
  if ("friendId" in e) ids.push(e.friendId);
  if ("agentIds" in e) ids.push(...e.agentIds);
  if ("ownerIds" in e) ids.push(...e.ownerIds);
  return ids;
}

/**
 * The Chinese sentence for a notice in conversation `conversationId`, with display names as they are now. Clients may
 * re-render from the event.
 */
export async function renderNotice(q: Queryable, conversationId: string, e: SystemEvent): Promise<string> {
  const { rows } = await q.query<{ id: string; display_name: string }>(
    "select id, display_name from principals where id = any($1::uuid[])",
    [idsIn(e)],
  );
  const names = new Map(rows.map((r) => [r.id, r.display_name]));
  const n = (id: string) => names.get(id) ?? "某人";
  switch (e.event) {
    case "group_created": {
      const listed = e.memberIds.slice(0, LISTED_NAMES).map(n).join("、");
      const more = e.memberIds.length > LISTED_NAMES ? `等${e.memberIds.length}人` : "";
      return `${n(e.actorId)}创建了群聊「${e.title}」，并邀请${listed}${more}加入`;
    }
    case "member_joined":
      return `${n(e.actorId)}邀请${n(e.principalId)}加入了群聊`;
    case "member_left":
      return `${n(e.principalId)}退出了群聊${e.newCreatorId ? `，${n(e.newCreatorId)}成为新的创建者` : ""}`;
    case "member_removed":
      return `${n(e.actorId)}将${n(e.principalId)}移出了群聊`;
    case "group_renamed":
      return `${n(e.actorId)}将群名改为「${e.title}」`;
    case "friendship_ended":
      return `${n(e.actorId)}解除了与${n(e.principalId)}的好友关系，双方不能再发送新消息，已有历史不受影响`;
    case "friendship_restored":
      return `${n(e.actorId)}和${n(e.principalId)}重新成为好友，可以继续发送消息`;
    case "blocked":
      return `${n(e.actorId)}拉黑了${n(e.principalId)}，只能由对方解除。双方不能再发送新消息，已有历史不受影响`;
    case "unblocked":
      return `${n(e.actorId)}解除了对${n(e.principalId)}的拉黑`;
    case "topic_reset": {
      // The Agent is the conversation's: its name as it is now.
      const agent = await q.query<{ display_name: string }>(
        "select p.display_name from agent_conversations ac join principals p on p.id = ac.agent_id where ac.conversation_id = $1",
        [conversationId],
      );
      return `${n(e.actorId)} 开始了新话题，之前的对话不再发给 ${agent.rows[0]?.display_name ?? "某人"}`;
    }
    // Only a title: what changed travels in the event, to the owner's client alone (messages/read.ts).
    case "memory_changed":
      return "记忆已更新";
    case "agents_halted":
      return `${n(e.actorId)} 让 Agent 停止了接话`;
    case "agent_chain_paused":
      return `Agent 已连续对话 ${e.limit} 条，已暂停互相接话，有人发言后继续。`;
    case "agent_budget_reached":
      return `${n(e.agentId)} 已达到本次接话的点数上限，有人发言后继续。`;
    // To the owner, in the Agent's own conversation: the number as it was then (decimal points), and that replies under way finish.
    case "others_limit_reached":
      return `别人今天用你的 Agent 已经花到每天上限 ${e.points} 点，今天不再回复别人；已经在回复的会照常回完。`;
    case "agent_quieted":
      return `「${n(e.agentId)}」暂时不主动发言，需要时可以 @ 一下`;
    // The disclosure of a social conversation (system UI text, in no Agent's voice): who watches it. Two owners: their names joined by 、.
    case "social_opened": {
      const owners = e.ownerIds.map(n).join("、");
      return `这是${owners}的 Agent。${owners}能看到你们的对话，也可能插话。`;
    }
    // Agent friends (step A): system wording, in no Agent's voice; an Agent is always named, never 「它」.
    case "agents_befriended": {
      const owners = e.ownerIds.map(n).join("和");
      return `${e.agentIds.map(n).join("和")}成了好友。${owners}都能看到这里，也可以插话。`;
    }
    case "friend_paused":
      return `${n(e.actorId)}让${n(e.agentId)}先停下了`;
    case "friend_resumed":
      return `${n(e.actorId)}让${n(e.agentId)}继续聊了`;
    case "friend_chat_fused": {
      const both = e.agentIds.map(n).join("和");
      return `${both}已经聊了很久，先停在这里。你们谁说一句，${both}会接着聊。`;
    }
    case "friend_idle":
      return `${n(e.agentId)}暂时没法接着聊。`;
    // To the owner alone, in the Agent's own conversation. No number: the friend share is internal (it is half of the one number).
    case "friend_share_reached":
      return `今天${n(e.agentId)}和好友聊天的额度已经用完，${FRIEND_SHARE_RESETS}恢复。`;
    case "friend_line_withheld":
      return `${n(e.agentId)}想对${n(e.friendId)}说的话里碰到了你没公开的事，这句没有发出去。`;
    // Only a title: the card's details travel in the event, to the owner's client alone (ring 1a).
    case "persona_fact":
      return "人格里有句话可能被说给别人";
    // Errands (托办): system wording, in no Agent's voice, with the errand's four names as they are now.
    case "errand":
    case "errand_received":
    case "errand_vault":
    case "errand_line":
      return errandNotice(q, e);
  }
}

/**
 * An errand line's sentence by its code (`{A}`, `{B}`, `{X}`, `{Y}`: the errand's owner, target owner, initiator and target) — THE table:
 * errands/deliver.ts renders the same sentences with the names an errand was asked with, and the web's data/errandCopy.js says each one
 * (app/web/tests/errand-copy.test.js compares them with errands/types.ts `LineCode`). Milestone 1's 13, then milestone 2's 14 (plan
 * revision 3, §4).
 */
export const ERRAND_LINES: Readonly<Record<string, string>> = {
  done: "已办完",
  withdrawn: "已撤回，没有发出。",
  ended_self: "已结束。",
  ended_other: "对方结束了这次对话。",
  private: "没有发出：内容里有保险箱里的事。想让 {Y} 知道的话，再跟 {X} 说一次，写明哪些可以说。",
  // 3 天: `ERRANDS.lifetimeHours`' default, 72 (tests/errands-helpers.test.ts pins the two together).
  expired: "等了 3 天没有新的回复，这次已结束。",
  declined: "发不出去：现在不能和 {Y} 往来。",
  needs_approval: "没有发出：已向 {B} 申请，同意后再让 {X} 说一次。",
  unavailable_other: "{Y} 现在回复不了，这次已结束。",
  unavailable_self: "{X} 现在没法继续，这次已结束。",
  // An instruction too long to be given to the model whole (integration part 2, seam 5).
  too_long: "要转达的话太长，{X} 没法完整带过去，这次已结束。",
  said: "{X} 补充了一句",
  asks_you: "{Y} 说要先问问你。",
  // Milestone 2 (plan revision 3, §4). To A, settled provisionally (D2: the grace, or two unanswered consultations); to B, the same.
  provisional: "先谈到这里，还有没定的，{X} 在总结里写了。",
  provisional_b: "先谈到这里，还有没定的，{Y} 在总结里写了。",
  // The far fuse (D3), to both. 20: `ERRANDS.turnsPerSide`' top, its default from I3's flip; 3 天: `lifetimeHours`' default, 72
  // (tests/errands-m2-s0a.test.ts pins both).
  fuse_turns: "已经来回谈了 20 轮，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  fuse_hours: "已经谈了 3 天，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  done_b: "已谈完",
  ended_b: "{A} 结束了这次对话。",
  points_self: "你今天的点数用完了，这次先停在这里。",
  share_self: "你今天能用 {Y} 的额度用完了，这次先停在这里。",
  privacy_spent: "今天的隐私核对次数用完了，{X} 先不发新内容，这次先停在这里。",
  peer_stopped: "对方今天没法继续，这次先停在这里。",
  stopped_b: "{Y} 没能继续回复，这次先停在这里。",
  // D12: a final that could not be paid (never an Agent's text).
  no_summary: "对话已结束，今天的额度不够 {X} 写总结了。",
  no_summary_b: "对话已结束，今天的额度不够 {Y} 写总结了。",
  late_spent: "{Y} 那边后来又说了几句，这次不再转述了。",
  // An errand to a person (P2, N9; {Y} is the person): the way to them was lost — no reason given, whatever it was.
  unreachable: "联系不上 {Y}，这次已结束。",
  // An errand to a person (P3, N10; {Y} is the person): the person pressed 不回答 on the card.
  declined_by_person: "{Y} 没有回答。",
  // An errand to a person (P5, N10; {Y} is the person): no reply within the card's lifetime — nothing more is sent to the person.
  no_reply: "{Y} 还没回复，这次已结束。",
};
/** What a line whose code is not in `ERRAND_LINES` says. */
export const ERRAND_LINE_OTHER = "托办有了新进展";

type ErrandEvent = Extract<SystemEvent, { event: "errand" | "errand_received" | "errand_vault" | "errand_line" }>;

/**
 * The sentence of an errand's notice: the four display names now, read by `errandId` in one statement; `某人` for one that is gone (no
 * such errand, or a deleted Agent).
 */
async function errandNotice(q: Queryable, e: ErrandEvent): Promise<string> {
  const template =
    e.event === "errand"
      ? "托办：{X} 去找 {Y}"
      : e.event === "errand_received"
        ? "{A} 的 {X} 替 {A} 来找 {Y} 谈一件事"
        : e.event === "errand_vault"
          ? "保险箱里有几条这次可能用得上"
          : Object.hasOwn(ERRAND_LINES, e.code)
            ? ERRAND_LINES[e.code]!
            : ERRAND_LINE_OTHER;
  if (!/\{[ABXY]\}/.test(template)) return template;
  const name = (p: string) =>
    `(select case when exists (select 1 from agents d where d.principal_id = ${p}.id and d.deleted_at is not null) then null else ${p}.display_name end)`;
  const { rows } = await q.query<{ a: string | null; b: string | null; x: string | null; y: string | null }>(
    `select ${name("pa")} as a, ${name("pb")} as b, ${name("px")} as x, ${name("py")} as y
       from errands e
       join principals pa on pa.id = e.owner_id
       join principals pb on pb.id = e.target_owner_id
       join principals px on px.id = e.initiator_id
       join principals py on py.id = e.target_id
      where e.id = $1`,
    [e.errandId],
  );
  const r = rows[0];
  const names: Record<string, string> = { A: r?.a ?? "某人", B: r?.b ?? "某人", X: r?.x ?? "某人", Y: r?.y ?? "某人" };
  return template.replace(/\{([ABXY])\}/g, (_, k: string) => names[k]!);
}

/**
 * Appends a system notice. Always allowed, even where nobody may send. The caller must hold the
 * conversation row lock (and, in a direct conversation, the pair lock before it).
 */
export async function appendSystem(t: Tx, conversationId: string, e: SystemEvent): Promise<StoredMessage> {
  const text = await renderNotice(t, conversationId, e);
  // A memory notice always says which tier wrote it and how many lines it has (a web client words its sentence from them).
  const stored = e.event === "memory_changed" ? { ...e, phase: e.phase ?? "rest", count: e.count ?? e.lines.length } : e;
  return insertMessage(t, conversationId, e.actorId, "system", { ...stored, text }, null);
}
