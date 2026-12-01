// Several attachments in one message, step 0 (design 2026-12-01 §3, §10; T4): no route writes an album yet, so the album
// specs store their rows straight in the local suite's database, as the service's T0 shape has them, from files uploaded
// through the real route. Local mode only (the database is reachable only there).
import { createRequire } from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { E2E_DATABASE, REMOTE, SERVICE_DIR, e2eDatabaseUrl } from "./env.mjs";

/** Runs `work(client)` on a connection to the suite's database, inside one transaction (as db.mjs, which refuses any other database). */
async function inTransaction(work) {
  if (REMOTE) throw new Error("the database is reachable only in the local suite");
  const pg = createRequire(path.join(SERVICE_DIR, "package.json"))("pg");
  const client = new pg.Client({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    const { rows } = await client.query("select current_database() as name");
    if (rows[0].name !== E2E_DATABASE) throw new Error(`refusing to change database ${rows[0].name}`);
    await client.query("begin");
    try {
      const out = await work(client);
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback");
      throw err;
    }
  } finally {
    await client.end();
  }
}

/** `person` uploads `file` ({name, mimeType, buffer}) to conversation `conversationId` through the real route; resolves with its id. */
export async function uploadApi(person, conversationId, file) {
  const res = await person.request.post(`/api/conversations/${conversationId}/attachments`, { multipart: { file } });
  if (res.status() !== 201) throw new Error(`upload: ${res.status()} ${await res.text()}`);
  return (await res.json()).id;
}

/** The stored files `ids` (in that order) as a message body holds them: `{id, name, size, inline, mime?}` — `person`'s unsent uploads there. */
async function filesOf(client, person, conversationId, ids) {
  const { rows } = await client.query(
    `select id::text as id, name, size::int as size, inline, mime from attachments
      where id = any($1::uuid[]) and conversation_id = $2 and uploader_id = $3 and message_id is null`,
    [ids, conversationId, person.id],
  );
  return ids.map((id) => {
    const r = rows.find((row) => row.id === id);
    if (!r) throw new Error(`no unsent upload ${id} of this person in this conversation`);
    return { id: r.id, name: r.name, size: r.size, inline: r.inline, ...(r.mime ? { mime: r.mime } : {}) };
  });
}

/** Stores a message of `senderId` in `conversationId` with `body` (kind `kind`) as the next seq, and links `ids` to it; resolves with its seq. */
async function insertMessage(client, conversationId, senderId, kind, body, ids = []) {
  const { rows } = await client.query(
    `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
     select $1, next.seq, $2, $3, $4::jsonb, $5 from next returning id, seq`,
    [conversationId, senderId, kind, JSON.stringify(body), `e2e-${randomUUID()}`],
  );
  if (ids.length > 0) await client.query("update attachments set message_id = $1 where id = any($2::uuid[])", [rows[0].id, ids]);
  return Number(rows[0].seq);
}

/**
 * An ALBUM of `person` in `conversationId`: the uploads `ids` (2 to 10, the sender's order), the caption `caption` (may be empty) and
 * a quote (`replyToSeq`), stored as T0's shape — `{text: caption, replyToSeq?, attachments: [...]}`, kind `file`, no `attachment` —
 * and every file linked to it, as the album route of step 1 will store it. Nothing is pushed or triggered (no route ran): a page
 * opened (or reloaded) after it reads it. Resolves with its seq.
 */
export function storeAlbum(person, conversationId, ids, caption = "", { replyToSeq } = {}) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 10) throw new Error("an album holds 2 to 10 files");
  return inTransaction(async (client) => {
    const attachments = await filesOf(client, person, conversationId, ids);
    const body = { text: caption, ...(replyToSeq ? { replyToSeq } : {}), attachments };
    return insertMessage(client, conversationId, person.id, "file", body, ids);
  });
}

/** A ONE-FILE message of `person` (today's shape, `{text, attachment}`), stored the same way (no reply is triggered). Resolves with its seq. */
export function storeOneFile(person, conversationId, id, caption = "") {
  return inTransaction(async (client) => {
    const [attachment] = await filesOf(client, person, conversationId, [id]);
    return insertMessage(client, conversationId, person.id, "file", { text: caption, attachment }, [id]);
  });
}

/**
 * A final reply of Agent `agentId` (owned by `ownerId`) in its conversation `conversationId`, posted by a finished run that covered
 * `coversSeq` and recorded `coverage` (`agent_runs.attachment_coverage`, T0's stored record: `[{seq, senderId, n, items:[{i, id,
 * state, reason?}]}]`): the message's `client_txn` is the run's id, as `postAsAgent` writes it. Resolves with the reply's seq.
 */
export function storeAgentReply({ conversationId, agentId, ownerId, coversSeq, text, coverage }) {
  return inTransaction(async (client) => {
    const run = await client.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, lane, attachment_coverage)
       values ('reply', $1, $2, $3, 'done', $4, now(), 'own', $5::jsonb) returning id::text as id`,
      [conversationId, agentId, ownerId, coversSeq, JSON.stringify(coverage)],
    );
    const { rows } = await client.query(
      `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
       select $1, next.seq, $2, 'text', $3::jsonb, $4 from next returning seq`,
      [conversationId, agentId, JSON.stringify({ text }), run.rows[0].id],
    );
    return Number(rows[0].seq);
  });
}

/** The hint an album's `text` ends in for a reader that knows only `attachment` (the service's `albumText`, design §4.4). */
export const albumHint = (n) => `（共 ${n} 个附件，刷新页面查看全部）`;

/**
 * What a tab from before step 0 reads of a wire message: it knows nothing of `attachments`, `caption` or a quote's `attachmentCount`
 * (it never reads them), so they are taken away — what is left is drawn by this bundle's own legacy path (data/viewmodel.js `readFiles`:
 * no `attachments`, a message read as before albums): the compatibility `attachment` (the first file) and `text` (the caption and the
 * hint). Changes `message` in place; returns it.
 */
export function asLegacyReader(message) {
  if (!message || typeof message !== "object") return message;
  delete message.attachments;
  delete message.caption;
  if (message.replyTo && typeof message.replyTo === "object") delete message.replyTo.attachmentCount;
  return message;
}

/** `asLegacyReader` over an API answer: its `messages` and its `message`. */
export function legacyAnswer(json) {
  if (json && Array.isArray(json.messages)) json.messages.forEach(asLegacyReader);
  if (json && json.message) asLegacyReader(json.message);
  return json;
}
