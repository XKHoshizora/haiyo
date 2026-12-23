// Writes a world (world.mjs) straight into the load database: sending is what is measured, not what prepares it. Rows are made by the
// database itself from lists of ids, so a thousand people with their history take a minute, not an evening. What is written is what the
// service's own writers leave behind for an ordinary past: people with a session, friends with their direct chat, Agents with their own
// conversation and the finished runs of its replies, groups, and messages whose words are picked from a few harmless phrases.

/** Harmless phrases, put together two or three at a time. */
const WORDS = [
  "好的，那就这样定了。", "我晚一点再看。", "今天的天气不错。", "周末要不要一起吃饭？", "这个我也不太确定，等我查一下。", "收到，谢谢。", "哈哈哈，太好笑了。",
  "明天上午十点可以吗？", "我刚到家。", "这张照片拍得真好。", "你先忙，回头聊。", "路上有点堵，可能会晚十分钟。", "行，听你的。", "那家店这周休息。",
  "我把东西放在门口了。", "有空的时候帮我看一眼，不急。", "刚才信号不好，没有听清。", "下个月再说吧。", "记得带伞。", "晚安，早点休息。",
];
const PERSONA = "一个耐心的助手，说话简短，先给结论再给理由。".repeat(6);
/** Conversations whose history one statement writes. */
const BATCH = 200;
/** The model the past replies were made with; the one the service is started with (run.mjs). */
export const MODEL_ID = "load-chat";

const column = (list, of) => list.map(of);
function* batches(list, size) {
  for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
}

/** Every conversation of the world in one form: who speaks in it (people first), how long it is, and how many days ago it was last written in. */
export function conversationsOf(world) {
  const daysAgo = (id) => (parseInt(id.slice(0, 6), 16) % 1000) / 100; // (0 to 10 days, decided by the id)
  return [
    ...world.directs.map((c) => ({ id: c.id, type: "direct", title: null, creatorId: c.a, people: [c.a, c.b], agents: [], history: c.history, daysAgo: daysAgo(c.id) })),
    ...world.groups.map((c) => ({ id: c.id, type: "group", title: c.title, creatorId: c.creatorId, people: c.memberIds, agents: c.agentIds, history: c.history, daysAgo: daysAgo(c.id) / 5 })),
    ...world.agents.map((c) => ({ id: c.conversationId, type: "agent", title: null, creatorId: c.ownerId, people: [c.ownerId], agents: [c.id], history: c.history, daysAgo: daysAgo(c.conversationId) })),
  ];
}

export async function seed(db, world) {
  const { people, agents, directs } = world;
  await db.query("begin");
  await db.query("set local synchronous_commit = off");
  await db.query(
    `insert into "user" (id, name, email, "emailVerified") select id, name, handle || '@load.invalid', true from unnest($1::text[], $2::text[], $3::text[]) as p (id, name, handle)`,
    [column(people, (p) => p.userId), column(people, (p) => p.name), column(people, (p) => p.handle)],
  );
  await db.query(
    `insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt", "userAgent")
     select id, uid, token, now() + interval '89 days', now(), now(), 'load' from unnest($1::text[], $2::text[], $3::text[]) as s (id, uid, token)`,
    [column(people, (p) => p.sessionId), column(people, (p) => p.userId), column(people, (p) => p.token)],
  );
  await db.query(
    "insert into principals (id, kind, handle, display_name, auth_user_id) select id, 'human', handle, name, uid from unnest($1::uuid[], $2::text[], $3::text[], $4::text[]) as p (id, handle, name, uid)",
    [column(people, (p) => p.id), column(people, (p) => p.handle), column(people, (p) => p.name), column(people, (p) => p.userId)],
  );
  await db.query(
    "insert into principals (id, kind, handle, display_name, owner_id) select id, 'agent', handle, name, owner from unnest($1::uuid[], $2::text[], $3::text[], $4::uuid[]) as p (id, handle, name, owner)",
    [column(agents, (a) => a.id), column(agents, (a) => a.namePart), column(agents, (a) => a.name), column(agents, (a) => a.ownerId)],
  );
  await db.query(
    `insert into agents (principal_id, intro, field, persona, persona_version, persona_checked_version, model_source, site_model_id, proactive)
     select id, '帮忙的', '日常', $3, 1, 1, 'site', $4, proactive from unnest($1::uuid[], $2::boolean[]) as a (id, proactive)`,
    [column(agents, (a) => a.id), column(agents, (a) => a.proactive), PERSONA, MODEL_ID],
  );
  await db.query("insert into friendships (a_id, b_id) select * from unnest($1::uuid[], $2::uuid[])", [column(directs, (d) => d.a), column(directs, (d) => d.b)]);

  const conversations = conversationsOf(world);
  await db.query(
    `insert into conversations (id, type, title, creator_id, seq, created_at)
     select id, type, title, creator, seq, now() - interval '60 days' from unnest($1::uuid[], $2::text[], $3::text[], $4::uuid[], $5::bigint[]) as c (id, type, title, creator, seq)`,
    [column(conversations, (c) => c.id), column(conversations, (c) => c.type), column(conversations, (c) => c.title), column(conversations, (c) => c.creatorId), column(conversations, (c) => c.history)],
  );
  await db.query("insert into direct_pairs (conversation_id, a_id, b_id) select * from unnest($1::uuid[], $2::uuid[], $3::uuid[])", [column(directs, (d) => d.id), column(directs, (d) => d.a), column(directs, (d) => d.b)]);
  await db.query("insert into agent_conversations (conversation_id, agent_id, owner_id) select * from unnest($1::uuid[], $2::uuid[], $3::uuid[])", [
    column(agents, (a) => a.conversationId), column(agents, (a) => a.id), column(agents, (a) => a.ownerId),
  ]);
  // (About one conversation in four holds a few messages its reader has not seen yet.)
  const seats = conversations.flatMap((c) => [...c.people, ...c.agents].map((who) => ({ id: c.id, who, read: c.history - (parseInt(who.slice(0, 2), 16) % 4 === 0 ? Math.min(3, c.history) : 0) })));
  await db.query(
    "insert into memberships (conversation_id, principal_id, role, joined_seq, read_seq, joined_at) select id, who, 'speaker', 0, read, now() - interval '60 days' from unnest($1::uuid[], $2::uuid[], $3::bigint[]) as m (id, who, read)",
    [column(seats, (s) => s.id), column(seats, (s) => s.who), column(seats, (s) => s.read)],
  );
  await db.query("commit");

  for (const part of batches(conversations, BATCH)) {
    // Agents write every other message of their own conversation and about one in six of a group's.
    await db.query(
      `insert into messages (conversation_id, seq, sender_id, kind, body, client_txn, created_at)
       select c.id, s.seq,
              case when c.type = 'agent' then (case when s.seq % 2 = 0 then agents[1] else people[1] end)
                   when cardinality(agents) > 0 and h.a % 6 = 0 then agents[1 + h.b % cardinality(agents)]
                   else people[1 + h.b % cardinality(people)] end,
              'text',
              jsonb_build_object('text', ($5::text[])[1 + h.a % 20] || ($5::text[])[1 + h.b % 20] || case when c.type = 'agent' and s.seq % 2 = 0 then repeat(($5::text[])[1 + h.c % 20], 6) else '' end),
              'h' || s.seq,
              now() - make_interval(secs => (c.days_ago + 30.0 * (c.history - s.seq) / c.history) * 86400)
         from unnest($1::uuid[], $2::text[], $3::int[], $4::float8[]) as c (id, type, history, days_ago)
         cross join lateral (select array(select m.principal_id from memberships m join principals p on p.id = m.principal_id where m.conversation_id = c.id and p.kind = 'human' order by 1) as people,
                                    array(select m.principal_id from memberships m join principals p on p.id = m.principal_id where m.conversation_id = c.id and p.kind = 'agent' order by 1) as agents) w
         cross join lateral generate_series(1, c.history) as s (seq)
         cross join lateral (select abs(hashtext(c.id::text || s.seq)::bigint) as a, abs(hashtext(s.seq || c.id::text)::bigint) as b, abs(hashtext('x' || s.seq || c.id)::bigint) as c) h`,
      [column(part, (c) => c.id), column(part, (c) => c.type), column(part, (c) => c.history), column(part, (c) => c.daysAgo), WORDS],
    );
  }
  await db.query(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, origin_seq, source, charge_to, model, created_at, started_at, admitted_at, finished_at)
     select 'reply', m.conversation_id, a.agent_id, a.owner_id, 'done', m.seq - 1, 'human', a.owner_id, 'own', array[a.owner_id], array[m.seq - 1], m.seq - 1, 'site', 'free', $1,
            m.created_at - interval '5 seconds', m.created_at - interval '5 seconds', m.created_at - interval '5 seconds', m.created_at
       from messages m join agent_conversations a on a.conversation_id = m.conversation_id and a.agent_id = m.sender_id`,
    [MODEL_ID],
  );
  await db.query("vacuum analyze");
}
