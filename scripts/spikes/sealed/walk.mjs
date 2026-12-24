// How long the search itself takes (app/service/src/messages/search.ts, walk.ts), on the service's own schema with every word locked:
// `small` has 1,000 messages in 10 chats, `large` 40,000 in 100 (half of them in one), `late` came last into a chat of 20,000; the rest is
// other people's. From app/service: npx tsx ../../scripts/spikes/sealed/walk.mjs [rows of the whole table, 80000]
// It works in a database of its own and drops it at the end.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { dropDatabase, makeDatabase, round, textOf, urlOf } from "./lib.mjs";

const from = (file) => import(pathToFileURL(path.join(process.cwd(), "src", file)).href);
const { parseTextKeys, seal, useTextKeys } = await from("words/lock.ts");
const { runMigrations } = await from("migrate.ts");
const { createDb } = await from("db.ts");
const { searchAll, searchConversation, decodeSearchCursor } = await from("messages/search.ts");
const { createSearches } = await from("messages/walk.ts");

const TOTAL = Number(process.argv[2] ?? 80_000);
const NAME = "mai_sealed_walk";
useTextKeys(parseTextKeys(`1:${Buffer.alloc(32, "a-spike's-key").toString("base64")}`));
await makeDatabase(NAME);
await runMigrations(urlOf(NAME), { quiet: true });
const db = createDb(urlOf(NAME));
try {
  await db.query("alter table messages set (autovacuum_enabled = false)");
  const person = async (name) =>
    (await db.query(
      `with u as (insert into "user" (id, name, email, "emailVerified") values ($1, $1, $1 || '@example.test', true) returning id)
       insert into principals (kind, handle, display_name, auth_user_id) select 'human', $1, $1, id from u returning id`,
      [name],
    )).rows[0].id;
  const people = { small: await person("small"), large: await person("large"), late: await person("late"), other: await person("other"), writer: await person("writer") };
  const chats = [
    ...Array.from({ length: 10 }, () => ({ who: "small", rows: 100 })),
    { who: "large", rows: 20_000 },
    ...Array.from({ length: 99 }, () => ({ who: "large", rows: 202 })),
    { who: "late", rows: 20_000, joined: 19_900 },
  ];
  const left = Math.max(0, TOTAL - chats.reduce((n, x) => n + x.rows, 0));
  chats.push(...Array.from({ length: 400 }, () => ({ who: "other", rows: Math.ceil(left / 400) })));
  for (const x of chats) {
    x.id = (await db.query("insert into conversations (type, creator_id, title, seq) values ('group', $1, 'a chat', $2) returning id", [people.writer, x.rows])).rows[0].id;
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)", [x.id, people[x.who], x.joined ?? 0]);
  }
  // Every chat spread over the same two years, the table in the order things were said.
  const queue = chats.flatMap((x) => Array.from({ length: x.rows }, (_, k) => ({ id: x.id, seq: k + 1, at: (k + 0.5) / x.rows }))).sort((a, b) => a.at - b.at);
  for (let i = 0; i < queue.length; i += 2000) {
    const part = queue.slice(i, i + 2000);
    await db.query(
      `insert into messages (conversation_id, seq, sender_id, kind, body, created_at)
       select u.c, u.s, $1, 'text', u.b, timestamptz '2025-01-01' + u.a * interval '700 days' from unnest($2::uuid[], $3::bigint[], $4::float8[], $5::jsonb[]) u (c, s, a, b)`,
      [people.writer, part.map((r) => r.id), part.map((r) => r.seq), part.map((r) => r.at), part.map((_, k) => JSON.stringify({ text: seal(textOf(i + k)) }))],
    );
  }
  await db.query("vacuum analyze messages");
  await db.query("analyze memberships");
  console.log(`${queue.length} messages`);

  const config = { searchStatementTimeoutMs: 3000, chatChoices: "on", siteModels: [] };
  const day = (iso) => (iso === null ? "the beginning" : iso.slice(0, 10));
  for (const batch of [250, 500, 1000]) {
    const deps = { db, searches: createSearches({ batch }), config };
    for (const who of ["small", "late", "large"]) {
      for (const [q, what] of [["没有人写过这个", "nothing"], ["天气", "the newest 20"]]) {
        const ms = [];
        let page;
        for (let k = 0; k < 5; k++) {
          const at = performance.now();
          page = await searchAll(deps, people[who], { q, limit: 20 }, config);
          ms.push(performance.now() - at);
        }
        ms.sort((a, b) => a - b);
        console.log(`batch ${batch}, ${who}, ${what}: ${round(ms[2])} ms, ${page.messages.length} found, looked back to ${day(page.lookedTo)}`);
      }
    }
  }
  // Somebody with very many, all the way back; and the one chat with half of them.
  const deps = { db, searches: createSearches(), config };
  const q = "没有人写过这个";
  const all = async (one) => {
    const at = performance.now();
    let answers = 0;
    let before;
    do {
      const page = await one(before);
      answers++;
      before = page.nextBefore ?? undefined;
    } while (before !== undefined);
    return `${answers} answers in ${round((performance.now() - at) / 1000)} s`;
  };
  console.log(`large, all 100 chats to the beginning: ${await all((before) => searchAll(deps, people.large, { q, limit: 20, ...(before ? { before: decodeSearchCursor(before) } : {}) }, config))}`);
  console.log(`large, the chat of 20,000 to the beginning: ${await all((before) => searchConversation(deps, people.large, chats[10].id, { q, limit: 20, before }, config))}`);
} finally {
  await db.pool.end();
  if (!process.argv.includes("--keep")) await dropDatabase(NAME);
}
