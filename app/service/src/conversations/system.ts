import type { Product } from "../agents/external/kind.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { insertMessage, type StoredMessage, type SystemEvent } from "../messages/model.ts";
import { externalWire, PRODUCT_NAMES } from "../messages/principals.ts";
import { givenUp } from "../words/lock.ts";
import { lockConversation } from "./store.ts";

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

// ---------- External Agents: the company line (design 2026-12-01 revision 4, §3.5 ruling I, §8.3; task S8)

/** What the company line reads of an external Agent: its product, and the processor its latest self-check read (null: none read). */
export interface ExternalOf {
  product: Product;
  processor: string | null;
}

/** Structured processor disclosure carried on `system.external` of join, social, errand_received and external_processor notices (W2). */
export interface ExternalNoticeMeta {
  agentId: string;
  product: Product;
  processor: string | null;
}

/**
 * §3.5: the vendor that is the processor whatever the product's configuration says — of a hosted assistant (the vendor runs it), of a
 * key-only product (Antigravity: a key of that vendor), and of Claude Code (the connector launches Claude Code with a
 * scrubbed environment — `app/connector/src/cli/claude.ts` `launchEnv` / `KEEP` drops `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
 * `CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY`, etc., and `launchArgs` passes `--setting-sources ""` — so every run through the connector
 * reaches Anthropic's own API), and of Codex (2026-12-11: the connector launches it with the same scrubbed environment —
 * `app/connector/src/cli/codex.ts` `codexEnv` drops `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `CODEX_*` — `--ignore-user-config` (no
 * `model_provider` of the home's config.toml), a forced ChatGPT login, and only the site's MCP server — so every run through the connector
 * reaches OpenAI; the real-machine check's planted `model_provider` was without effect).
 * NOT DeepSeek Harness (2026-12-11, its desktop plugin: docs/design/2026-12-11-dsh-desktop-plugin.md §4): a run goes to whichever route
 * the owner picked in his app — his DeepSeek login or any provider he configured there (measured on MiniMax) — so no vendor is fixed: its
 * company is what was read, else 「DeepSeek Harness 背后的公司和模型服务商」.
 */
const VENDORS: Readonly<Partial<Record<Product, string>>> = {
  antigravity: "Google",
  claude_code: "Anthropic",
  codex: "OpenAI",
  dots: "OpenAI",
  grok: "xAI",
  muse: "Meta",
  claude_app: "Anthropic",
  chatgpt: "OpenAI",
};

/**
 * §3.5 resolved processor for structured metadata (`system.external.processor`): the vendor for vendor-fixed products (`VENDORS`), else
 * the trimmed self-check processor, else null when unreadable (W2 displays `{产品} 背后的公司和模型服务商` for null).
 */
export function processorOf(x: ExternalOf): string | null {
  const read = x.processor?.trim() ?? "";
  return VENDORS[x.product] ?? (read !== "" ? read : null);
}

/**
 * §3.5 `{公司}`, THE actual processor: the vendor for vendor-fixed products (`VENDORS`); for other local products the provider its
 * self-check read from the product's effective configuration (`external_agents.processor`); none read → 「{产品} 背后的公司和模型服务商」.
 */
export function companyOf(x: ExternalOf): string {
  return processorOf(x) ?? `${PRODUCT_NAMES[x.product]} 背后的公司和模型服务商`;
}

/**
 * §8.3 — the one place it is spelt: 「{Agent} 是外接的 {产品}，{Agent} 读到的内容会交给 {公司} 处理和保存。」 (the Agent by its name where §8.3
 * wrote 「它」, review #32; the web's `EXTERNAL_COPY.company` says the same).
 */
const lineOf = (agent: string, product: Product, company: string): string => `${agent} 是外接的 ${PRODUCT_NAMES[product]}，${agent} 读到的内容会交给 ${company} 处理和保存。`;

/** The company line of external Agent `agent` (its display name) as it is now (§3.5). */
export const companyLine = (agent: string, x: ExternalOf): string => lineOf(agent, x.product, companyOf(x));

/** Single object when one external Agent is disclosed, array when multiple, undefined when none. */
const packExternalMeta = (metas: readonly ExternalNoticeMeta[]): ExternalNoticeMeta | ExternalNoticeMeta[] | undefined =>
  metas.length === 0 ? undefined : metas.length === 1 ? metas[0] : [...metas];

/**
 * SQL: what the company line reads of principal `p` (an alias, spliced in) — `{product, processor}` as `jsonb` when it is an external Agent
 * (its `agents.producer`, its `external_agents` row), else null. One scalar subquery, each table by its key.
 */
export const externalOfSql = (p: string): string =>
  `(select jsonb_build_object('product', xr.product, 'processor', xr.processor)
      from agents xg join external_agents xr on xr.agent_id = xg.principal_id
     where xg.principal_id = ${p}.id and xg.producer = 'external')`;

/** A sentence with no full stop of its own, then its lines (each ends with its own `。`): one notice. */
const withLines = (sentence: string, lines: readonly string[]): string => (lines.length === 0 ? sentence : `${sentence}。${lines.join("")}`);

/** The names statement of `renderNotice` as it always was (S8's switch off). */
const NAMES = "select id, display_name from principals where id = any($1::uuid[])";
/**
 * The names statement with S8's switch on: the same names, plus what the company line reads of each principal (`externalOfSql`).
 * One statement, as before. Later human joiners are disclosed once on first open (messages/read.ts `listMessages`), not repeated on
 * every human's `member_joined`.
 */
const NAMES_EXTERNAL = `select p.id, p.display_name, ${externalOfSql("p")} as external from principals p where p.id = any($1::uuid[])`;

type NamedRow = { id: string; display_name: string; external?: ExternalOf | null };

const errandNameSql = (p: string) =>
  `(select case when exists (select 1 from agents d where d.principal_id = ${p}.id and d.deleted_at is not null) then null else ${p}.display_name end)`;

/** One external Agent already in a group when a later joiner joined: its first-open `external_processor` disclosure (§3.5; S8). */
export interface LaterJoinerDisclosure {
  agentId: string;
  joinedSeq: number;
  text: string;
  external: ExternalNoticeMeta;
}

/**
 * Current external Agents in group `conversationId` that joined BEFORE a later joiner (`xm.joined_seq < joinedSeq`), ordered by join seq
 * and id: the one-time first-open `external_processor` disclosures `messages/read.ts` delivers to that later joiner.
 */
export async function laterJoinerDisclosures(q: Queryable, conversationId: string, joinedSeq: number): Promise<LaterJoinerDisclosure[]> {
  const { rows } = await q.query<{ id: string; display_name: string; joined_seq: string; external: ExternalOf }>(
    `select p.id, p.display_name, xm.joined_seq::text, ${externalOfSql("p")} as external
       from memberships xm
       join agents xa on xa.principal_id = xm.principal_id and xa.producer = 'external'
       join principals p on p.id = xm.principal_id
      where xm.conversation_id = $1 and xm.left_seq is null and xm.joined_seq < $2::bigint
      order by xm.joined_seq, xm.principal_id`,
    [conversationId, joinedSeq],
  );
  return rows
    .filter((r) => r.external !== null)
    .map((r) => ({
      agentId: r.id,
      joinedSeq: Number(r.joined_seq),
      text: companyLine(r.display_name, r.external),
      external: { agentId: r.id, product: r.external.product, processor: processorOf(r.external) },
    }));
}

/**
 * S8 disclosure formatter for `errand_received` (for S7 `errands/deliver.ts:108` when rendering with saved ask names): appends the company
 * line(s) for any external initiator/target using `savedNames` (retaining the names saved at ask time even if renamed since; `null` omits a
 * deleted Agent) and returns `system.external` metadata. With S8's switch off: returns `{ text: sentence }` with zero queries.
 */
export async function discloseErrandReceived(
  q: Queryable,
  errandId: string,
  sentence: string,
  savedNames?: { x: string | null; y: string | null },
): Promise<{ text: string; external?: ExternalNoticeMeta | ExternalNoticeMeta[] }> {
  if (externalWire() === null) return { text: sentence };
  const { rows } = await q.query<{
    x_id: string;
    y_id: string;
    x: string | null;
    y: string | null;
    x_ext: ExternalOf | null;
    y_ext: ExternalOf | null;
  }>(
    `select e.initiator_id as x_id, e.target_id as y_id,
            ${savedNames === undefined ? `${errandNameSql("px")} as x, ${errandNameSql("py")} as y` : "null::text as x, null::text as y"},
            ${externalOfSql("px")} as x_ext, ${externalOfSql("py")} as y_ext
       from errands e
       join principals px on px.id = e.initiator_id
       join principals py on py.id = e.target_id
      where e.id = $1`,
    [errandId],
  );
  const r = rows[0];
  if (!r) return { text: sentence };
  const xName = savedNames === undefined ? r.x : savedNames.x;
  const yName = savedNames === undefined ? r.y : savedNames.y;
  const lines: string[] = [];
  const metas: ExternalNoticeMeta[] = [];
  if (xName !== null && r.x_ext) {
    lines.push(companyLine(xName, r.x_ext));
    metas.push({ agentId: r.x_id, product: r.x_ext.product, processor: processorOf(r.x_ext) });
  }
  if (yName !== null && r.y_ext) {
    lines.push(companyLine(yName, r.y_ext));
    metas.push({ agentId: r.y_id, product: r.y_ext.product, processor: processorOf(r.y_ext) });
  }
  const external = packExternalMeta(metas);
  return { text: withLines(sentence, lines), ...(external === undefined ? {} : { external }) };
}

/**
 * The Chinese sentence for a notice in conversation `conversationId`, with display names as they are now. Clients may
 * re-render from the event.
 * External Agents (S8, with its switch on — messages/principals.ts `externalWire`): an external Agent's join (`member_joined`), a person's
 * join where external Agents are (each one's line, once to each later joiner), and a social conversation's disclosure (`social_opened`,
 * also a new errand thread's) carry the company line of each external Agent concerned (§3.5), after the sentence. With the switch off the
 * statement and every sentence are as before.
 */
export async function renderNotice(q: Queryable, conversationId: string, e: SystemEvent): Promise<string> {
  return (await renderNoticeDetail(q, conversationId, e)).text;
}

/**
 * The stored sentences of the notices that name one of `ids` (an erased account: accounts/erase.ts, after its tombstones are written), made
 * again from their events with the names of now. A reader's client draws a notice from its event; the sentence is what is left where it
 * cannot, and it keeps no name of someone who is gone. By the ids in the event, never by a name found in the words: so also where the
 * sentence itself did not open. (Another word of the event that did not, a group's title, is quoted as the sentence for that.)
 */
export async function renameInNotices(t: Tx, ids: readonly string[]): Promise<void> {
  const { rows } = await t.query<{ id: string; conversation_id: string; body: SystemEvent & { text: string } }>(
    `select m.id::text as id, m.conversation_id, m.body from messages m
      where m.kind = 'system' and m.body ? 'event' and m.body ? 'text' and m.body ->> 'event' not in ('memory_changed', 'learned_week')
        and (exists (select 1 from unnest($1::text[]) i (id) where strpos(m.body::text, i.id) > 0)
             or m.body ->> 'errandId' in (select e.id::text from errands e where e.owner_id = any($1::uuid[]) or e.target_owner_id = any($1::uuid[])))
      order by m.id`,
    [ids],
  );
  for (const r of rows) {
    // (An event no code writes any more has no sentence to be made again: left as it is.)
    const text = ((await renderNoticeDetail(t, r.conversation_id, r.body)) as { text?: string } | undefined)?.text;
    if (text !== undefined && text !== r.body.text) await t.query("update messages set body = jsonb_set(body, '{text}', to_jsonb($2::text)) where id = $1", [r.id, givenUp(text)]);
  }
}

/**
 * What one person did about another, by whoever did it and to whom: as each is called, 你 for the reader (mydata/lines.ts), as the web tells
 * it (`noticeText`). A block and its lifting are told to whoever did it alone (messages/read.ts).
 */
export const BETWEEN_TWO: Readonly<Record<"friendship_ended" | "friendship_restored" | "blocked" | "unblocked", (who: string, whom: string) => string>> = {
  friendship_ended: (who, whom) => `${who}解除了与${whom}的好友关系，双方不能再发送新消息，已有历史不受影响`,
  friendship_restored: (who, whom) => `${who}和${whom}重新成为好友，可以继续发送消息`,
  blocked: (who, whom) => `${who}拉黑了${whom}。双方不能再发送新消息，已有历史不受影响`,
  unblocked: (who, whom) => `${who}解除了对${whom}的拉黑`,
};

/** Internal renderer returning both the Chinese sentence and any `system.external` metadata (for `appendSystem`). */
async function renderNoticeDetail(
  q: Queryable,
  conversationId: string,
  e: SystemEvent,
): Promise<{ text: string; external?: ExternalNoticeMeta | ExternalNoticeMeta[] }> {
  const on = externalWire() !== null;
  const { rows } = await q.query<NamedRow>(on ? NAMES_EXTERNAL : NAMES, [idsIn(e)]);
  const names = new Map(rows.map((r) => [r.id, r.display_name]));
  const n = (id: string) => names.get(id) ?? "某人";
  /** The company lines and structured metadata of the external Agents among `ids` (S8; none with the switch off). */
  const disclose = (ids: readonly string[]): { lines: string[]; external?: ExternalNoticeMeta | ExternalNoticeMeta[] } => {
    const lines: string[] = [];
    const metas: ExternalNoticeMeta[] = [];
    for (const id of ids) {
      const r = rows.find((x) => x.id === id);
      if (r?.external) {
        lines.push(companyLine(r.display_name, r.external));
        metas.push({ agentId: r.id, product: r.external.product, processor: processorOf(r.external) });
      }
    }
    const external = packExternalMeta(metas);
    return { lines, ...(external === undefined ? {} : { external }) };
  };
  switch (e.event) {
    case "group_created": {
      const listed = e.memberIds.slice(0, LISTED_NAMES).map(n).join("、");
      const more = e.memberIds.length > LISTED_NAMES ? `等${e.memberIds.length}人` : "";
      return { text: `${n(e.actorId)}创建了群聊「${e.title}」，并邀请${listed}${more}加入` };
    }
    case "member_joined": {
      if (e.actorId === e.principalId) return { text: `${n(e.principalId)}加入了群聊` };
      const sentence = `${n(e.actorId)}邀请${n(e.principalId)}加入了群聊`;
      if (!on) return { text: sentence };
      // Only an external Agent's OWN join carries its company line; a human joining later is disclosed once on first open
      // (messages/read.ts `listMessages`), never repeating the lines to existing members.
      const { lines, external } = disclose([e.principalId]);
      return { text: withLines(sentence, lines), ...(external === undefined ? {} : { external }) };
    }
    case "member_left":
      if (e.watching) return { text: `${n(e.principalId)}不再是群成员，因 Agent 还在群里，仍可旁观` };
      return { text: `${n(e.principalId)}退出了群聊${e.newCreatorId ? `，${n(e.newCreatorId)}成为新的创建者` : ""}` };
    case "member_removed":
      return { text: `${n(e.actorId)}将${n(e.principalId)}移出了群聊${e.watching ? `，${n(e.principalId)}的 Agent 还在群里，仍可旁观` : ""}` };
    case "agent_pulled":
      return { text: `${n(e.actorId)}把${n(e.agentId)}拉进了群` };
    case "agent_group_fused":
      return { text: `${n(e.agentId)}和群里的伙伴已经聊了很久，先停在这里。哪位主人说一句，大家就能接着聊。` };
    case "group_line_withheld":
      return { text: e.unchecked
        ? `${n(e.agentId)}想在群里说句话，但现在没法检查里面有没有你没公开的事，这句没有发出去。`
        : `${n(e.agentId)}想在群里说的话里碰到了你没公开的事，这句没有发出去。` };
    case "group_renamed":
      return { text: `${n(e.actorId)}将群名改为「${e.title}」` };
    case "friendship_ended":
    case "friendship_restored":
    case "blocked":
    case "unblocked":
      return { text: BETWEEN_TWO[e.event](n(e.actorId), n(e.principalId)) };
    case "topic_reset": {
      // The Agent is the conversation's: its name as it is now.
      const agent = await q.query<{ display_name: string }>(
        "select p.display_name from agent_conversations ac join principals p on p.id = ac.agent_id where ac.conversation_id = $1",
        [conversationId],
      );
      return { text: `${n(e.actorId)} 开始了新话题，之前的对话不再发给 ${agent.rows[0]?.display_name ?? "某人"}` };
    }
    // Only a title: what changed, and what was asked for and was not done, travels in the event, to the owner's client alone
    // (messages/read.ts). A notice with no lines tells of nothing written.
    case "memory_changed":
      if (e.lines.length > 0) return { text: "记忆已更新" };
      return { text: `记忆没有更新${e.notKept?.length ? `，有 ${e.notKept.length} 件事没做成` : ""}` };
    // Only a title too: the words and the notes they rest on are fetched when it is read, for the owner alone (memory/digest.ts).
    case "learned_week":
      return { text: "最近记下的" };
    case "agents_halted":
      return { text: `${n(e.actorId)} 让 Agent 停止了接话` };
    case "agent_chain_paused":
      return { text: `Agent 已连续对话 ${e.limit} 条，已暂停互相接话，有人发言后继续。` };
    case "agent_budget_reached":
      return { text: `${n(e.agentId)}和别的 Agent 聊天花到了上限，有人说话后继续。` };
    // To the owner, in the Agent's own conversation: the number as it was then (decimal points), and that replies under way finish. When
    // they work again is the event's `resetsAt`, which the web says in its viewer's clock (task TZ); these words name no time and no 今天,
    // which is not the accounting day for most of the world.
    case "others_limit_reached":
      return { text: `别人已用完你定的每天 ${e.points} 点，先不回复别人，下次重新算时恢复；已经在回复的会照常回完。` };
    case "agent_quieted":
      return { text: `「${n(e.agentId)}」暂时不主动发言，需要时可以 @ 一下` };
    // The disclosure of a social conversation (system UI text, in no Agent's voice): who watches it. Two owners: their names joined by 、.
    case "social_opened": {
      const owners = e.ownerIds.map(n).join("、");
      const sentence = `这是${owners}的 Agent。${owners}能看到你们的对话，也可能插话。`;
      // Each external Agent of the conversation says what it is (S8): after the disclosure, which ends with its own `。`.
      const { lines, external } = on ? disclose(e.agentIds) : { lines: [] as string[], external: undefined };
      return { text: [sentence, ...lines].join(""), ...(external === undefined ? {} : { external }) };
    }
    // Agent friends (step A): system wording, in no Agent's voice; an Agent is always named, never 「它」.
    case "agents_befriended": {
      const owners = e.ownerIds.map(n).join("和");
      return { text: `${e.agentIds.map(n).join("和")}成了好友。${owners}都能看到这里，也可以插话。` };
    }
    case "friend_paused":
      return { text: `${n(e.actorId)}让${n(e.agentId)}先停下了` };
    case "friend_resumed":
      return { text: `${n(e.actorId)}让${n(e.agentId)}继续聊了` };
    case "friend_chat_fused": {
      const both = e.agentIds.map(n).join("和");
      return { text: `${both}已经聊了很久，先停在这里。你们谁说一句，${both}会接着聊。` };
    }
    case "friend_idle":
      return { text: `${n(e.agentId)}暂时没法接着聊。` };
    // To the owner alone, in the Agent's own conversation. No number: the friend share is internal (it is half of the one number).
    case "friend_share_reached":
      return { text: `今天${n(e.agentId)}和好友聊天的额度已经用完，${FRIEND_SHARE_RESETS}恢复。` };
    case "friend_line_withheld":
      return { text: e.unchecked
        ? `${n(e.agentId)}想对${n(e.friendId)}说句话，但现在没法检查里面有没有你没公开的事，这句没有发出去。`
        : `${n(e.agentId)}想对${n(e.friendId)}说的话里碰到了你没公开的事，这句没有发出去。` };
    // Only a title: the card's details travel in the event, to the owner's client alone (ring 1a).
    case "persona_fact":
      return { text: "人设里有句话可能被说给别人" };
    // Errands (托办): system wording, in no Agent's voice, with the errand's four names as they are now.
    case "errand":
    case "errand_received":
    case "errand_vault":
    case "errand_line":
      return errandNoticeDetail(q, e);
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
  private: "没有发出：内容里有保险箱里的事。想让{Y}知道的话，再跟{X}说一次，写明哪些可以说。",
  // 3 天: `ERRANDS.lifetimeHours`' default, 72 (tests/errands-helpers.test.ts pins the two together).
  expired: "等了 3 天没有新的回复，这次已结束。",
  declined: "发不出去：现在不能和{Y}往来。",
  needs_approval: "没有发出：已向{B}申请，同意后再让{X}说一次。",
  unavailable_other: "{Y}现在回复不了，这次已结束。",
  unavailable_self: "{X}现在没法继续，这次已结束。",
  // An instruction too long to be given to the model whole (integration part 2, seam 5).
  too_long: "要转达的话太长，{X}没法完整带过去，这次已结束。",
  said: "{X}补充了一句",
  asks_you: "{Y}说要先问问你。",
  // Milestone 2 (plan revision 3, §4). To A, settled provisionally (D2: the grace, or two unanswered consultations); to B, the same.
  provisional: "先谈到这里，还有没定的，{X}在总结里写了。",
  provisional_b: "先谈到这里，还有没定的，{Y}在总结里写了。",
  // The far fuse (D3), to both. 20: `ERRANDS.turnsPerSide`' top, its default from I3's flip; 3 天: `lifetimeHours`' default, 72
  // (tests/errands-m2-s0a.test.ts pins both).
  fuse_turns: "已经来回谈了 20 轮，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  fuse_hours: "已经谈了 3 天，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  done_b: "已谈完",
  ended_b: "{A}结束了这次对话。",
  // What X may use of A's points is used up: the allowance and the balance, or the balance alone for a model that is paid for (never
  // "today's points" while some of A's free amount is left).
  points_self: "{X}能用的点数用完了，这次先停在这里。",
  share_self: "你今天能用{Y}的额度用完了，这次先停在这里。",
  privacy_spent: "今天的隐私核对次数用完了，{X}先不发新内容，这次先停在这里。",
  peer_stopped: "对方今天没法继续，这次先停在这里。",
  stopped_b: "{Y}没能继续回复，这次先停在这里。",
  // D12: a final that could not be paid (never an Agent's text).
  no_summary: "对话已结束，今天的额度不够{X}写总结了。",
  no_summary_b: "对话已结束，今天的额度不够{Y}写总结了。",
  late_spent: "{Y}那边后来又说了几句，这次不再转述了。",
  // An errand to a person (P2, N9; {Y} is the person): the way to them was lost — no reason given, whatever it was.
  unreachable: "联系不上{Y}，这次已结束。",
  // An errand to a person (P3, N10; {Y} is the person): the person pressed 不回答 on the card.
  declined_by_person: "{Y}没有回答。",
  // An errand to a person (P5, N10; {Y} is the person): no reply within the card's lifetime — nothing more is sent to the person.
  no_reply: "{Y}还没回复，这次已结束。",
  // One life (design 2026-12-08 §4; {X} the Agent, {Y} the person): the card closed while X's supplement was staged or held — it is
  // removed, never posted after the close.
  supplement_unsent: "{X}还没发出的补充没有发给{Y}。",
  // The back office (migration 118): an operator ended it (a person's account disabled; later `errand.end`) — to both owners alike.
  ended_operator: "这次托办已被管理员结束。",
  // `provisional` / `provisional_b` once that side's summary will not be written (its final refused): nothing said of a summary.
  unsettled: "先谈到这里，还有没定的。",
  unsettled_b: "先谈到这里，还有没定的。",
};
/** What a line whose code is not in `ERRAND_LINES` says. */
const ERRAND_LINE_OTHER = "托办有了新进展";

export type ErrandEvent = Extract<SystemEvent, { event: "errand" | "errand_received" | "errand_vault" | "errand_line" }>;

/** What an errand's notice says, {A}, {B}, {X} and {Y} where its names go: those of now (below), or those of the ask (errands/deliver.ts). */
export const errandTemplate = (e: ErrandEvent): string =>
  e.event === "errand"
    ? "托办：{X}去找{Y}"
    : e.event === "errand_received"
      ? "{A}的{X}替{A}来找{Y}谈一件事"
      : e.event === "errand_vault"
        ? "保险箱里有几条这次可能用得上"
        : Object.hasOwn(ERRAND_LINES, e.code)
          ? ERRAND_LINES[e.code]!
          : ERRAND_LINE_OTHER;

/**
 * The sentence of an errand's notice: the four display names now, read by `errandId` in one statement; `某人` for one that is gone (no
 * such errand, or a deleted Agent).
 */
async function errandNoticeDetail(q: Queryable, e: ErrandEvent): Promise<{ text: string; external?: ExternalNoticeMeta | ExternalNoticeMeta[] }> {
  const template = errandTemplate(e);
  if (!/\{[ABXY]\}/.test(template)) return { text: template };
  // S8 (its switch on): B's card says what an external initiator or recipient is (§3.5), the line beside each — read by the same statement.
  const lined = e.event === "errand_received" && externalWire() !== null;
  const { rows } = await q.query<{
    a: string | null;
    b: string | null;
    x: string | null;
    y: string | null;
    x_id?: string;
    y_id?: string;
    x_ext?: ExternalOf | null;
    y_ext?: ExternalOf | null;
  }>(
    `select ${errandNameSql("pa")} as a, ${errandNameSql("pb")} as b, ${errandNameSql("px")} as x, ${errandNameSql("py")} as y${lined ? `, e.initiator_id as x_id, e.target_id as y_id, ${externalOfSql("px")} as x_ext, ${externalOfSql("py")} as y_ext` : ""}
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
  const sentence = template.replace(/\{([ABXY])\}/g, (_, k: string) => names[k]!);
  if (!lined || !r) return { text: sentence };
  const lines: string[] = [];
  const metas: ExternalNoticeMeta[] = [];
  if (r.x !== null && r.x_ext && r.x_id) {
    lines.push(companyLine(r.x, r.x_ext));
    metas.push({ agentId: r.x_id, product: r.x_ext.product, processor: processorOf(r.x_ext) });
  }
  if (r.y !== null && r.y_ext && r.y_id) {
    lines.push(companyLine(r.y, r.y_ext));
    metas.push({ agentId: r.y_id, product: r.y_ext.product, processor: processorOf(r.y_ext) });
  }
  const external = packExternalMeta(metas);
  return { text: withLines(sentence, lines), ...(external === undefined ? {} : { external }) };
}

// ---------- External Agents: the processor notice (§3.5, event `external_processor`; S8)

/**
 * The processor notice: the company line with the company the Agent's processor changed to, posted once in each conversation the Agent
 * is a member of. Not one of `SystemEvent`'s (messages/model.ts, not S8's file): appended by `discloseProcessor` alone, read as any
 * notice (its event and sentence travel to every reader of the conversation). `external` carries the agreed `{agentId, product, processor}`
 * metadata W2 renders from. `at`: the change (`external_agents.processor_at`, as `exactTs` prints it), what makes it once per conversation.
 */
interface ExternalProcessorEvent {
  event: "external_processor";
  actorId: string;
  agentId: string;
  external: ExternalNoticeMeta;
  at: string;
}

/**
 * §3.5: a self-check (S2's hub, from C4's read-back) read processor `processor` for external Agent `agentId`. When the company the line
 * names changes (`companyOf`: never for a vendor-fixed product in `VENDORS`, whose company is the vendor), the change is stored with its time
 * (`processor_at`: when the processor last changed) and every conversation the Agent was a current member of before it is told, ONCE:
 * one `external_processor` notice each, in a transaction of its own — that conversation's row locked (`lockConversation`), then only
 * reads and the insert; no Agent's row is taken. A conversation that already has the notice of this change, or that the Agent joined
 * after it (its join's line names the new company already), is not told again. Every call tells the conversations still missing the
 * current change's notice, so a notice lost to a stop between the change and its posting is posted by the next self-check. The processor
 * itself is stored even when the company does not change. An Agent that is not external: nothing. Returns the notices posted, for the
 * caller to publish after commit. Lock order: the Agent's `external_agents` row alone (its own transaction), then each conversation alone.
 */
// Test seam: Exercise the reserved processor-change transaction and its once-only notices.
export async function discloseProcessor(db: Db, agentId: string, processor: string | null): Promise<StoredMessage[]> {
  const change = await db.tx(async (t) => {
    const { rows } = await t.query<{ product: Product; processor: string | null; at: string | null }>(
      `select xa.product, xa.processor, ${exactTs("xa.processor_at")} as at
         from external_agents xa join agents ag on ag.principal_id = xa.agent_id and ag.producer = 'external'
        where xa.agent_id = $1 for update of xa`,
      [agentId],
    );
    const r = rows[0];
    if (!r) return null;
    const resolved = processorOf({ product: r.product, processor });
    const company = companyOf({ product: r.product, processor });
    if (r.processor === processor) return { product: r.product, processor: resolved, company, at: r.at };
    const moved = companyOf({ product: r.product, processor: r.processor }) !== company;
    const { rows: stored } = await t.query<{ at: string | null }>(
      `update external_agents set processor = $2, processor_at = case when $3 then clock_timestamp() else processor_at end, updated_at = now()
        where agent_id = $1 returning ${exactTs("processor_at")} as at`,
      [agentId, processor, moved],
    );
    return { product: r.product, processor: resolved, company, at: stored[0]!.at };
  });
  if (change === null || change.at === null) return [];
  const { rows: places } = await db.query<{ conversation_id: string }>(
    "select ms.conversation_id from memberships ms where ms.principal_id = $1 and ms.left_seq is null and ms.joined_at < $2::timestamptz order by ms.conversation_id",
    [agentId, change.at],
  );
  const posted: StoredMessage[] = [];
  for (const { conversation_id: conversationId } of places) {
    const notice = await db.tx(async (t) => {
      if (!(await lockConversation(t, conversationId))) return null;
      // Under the conversation's row: still a member since before the change, and not told of it yet.
      const due = await t.query(
        `select 1 from memberships ms
          where ms.conversation_id = $1 and ms.principal_id = $2 and ms.left_seq is null and ms.joined_at < $3::timestamptz
            and not exists (select 1 from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'system'
                             and m.body ->> 'event' = 'external_processor' and m.body ->> 'at' = $4)`,
        [conversationId, agentId, change.at, change.at],
      );
      if (due.rowCount === 0) return null;
      const e: ExternalProcessorEvent = {
        event: "external_processor",
        actorId: agentId,
        agentId,
        external: { agentId, product: change.product, processor: change.processor },
        at: change.at!,
      };
      // The Agent's name as it is now (as every notice's); the company as it was changed to.
      const named = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agentId]);
      return insertMessage(t, conversationId, agentId, "system", { ...e, text: lineOf(named.rows[0]?.display_name ?? "某人", change.product, change.company) }, null);
    });
    if (notice !== null) posted.push(notice);
  }
  return posted;
}

/**
 * Appends a system notice. Always allowed, even where nobody may send. The caller must hold the
 * conversation row lock (and, in a direct conversation, the pair lock before it).
 */
export async function appendSystem(t: Tx, conversationId: string, e: SystemEvent, agentsFrom?: number): Promise<StoredMessage> {
  const { text, external } = await renderNoticeDetail(t, conversationId, e);
  // A memory notice always says which tier wrote it and how many lines it has (a web client words its sentence from them).
  const stored = e.event === "memory_changed" ? { ...e, phase: e.phase ?? "rest", count: e.count ?? e.lines.length } : e;
  return insertMessage(t, conversationId, e.actorId, "system", { ...stored, ...(external === undefined ? {} : { external }), ...(agentsFrom === undefined ? {} : { agentsFrom }), text }, null);
}
