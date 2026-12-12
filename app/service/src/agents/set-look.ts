import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { AppError } from "../errors.ts";
import { drawingOnMessage } from "../images/records.ts";
import type { LookAudience } from "../sync/hub.ts";
import { firstLookFailed } from "./first-look.ts";
import { LOOK_MAX_BYTES, lookFilesOf, lookViewOf, readLookFile, storeLookFiles, swapLook, type LookView } from "./look-store.ts";
import { lookWriterReady } from "./look-writer.ts";
import { lockOwnedAgent } from "./store.ts";

/** The owner's view of a look: the stored view and whether 看图重写 can be served (every route that answers with a look). */
export const ownLook = (config: Parameters<typeof lookWriterReady>[0], look: LookView | null | undefined) => (look ? { ...look, writer: lookWriterReady(config) } : null);

/**
 * THE way a picture becomes a look (designs 2026-12-07, 10 and 13). An upload, 设为形象 and a first portrait meet before even
 * the first decode. A portrait also has to be the Agent's FIRST revision: while the vendor was drawing, its owner may have set
 * another and even removed it. Under the same Agent lock that serialises those changes, finish that one request with the swap.
 * A second worker copying a recovered picture loses here too, and storeLookFiles takes its two unneeded files back.
 */
export async function setLook(app: FastifyInstance, log: FastifyBaseLogger, ownerId: string, id: string, body: Buffer, firstRun?: string) {
  if (body.length > LOOK_MAX_BYTES) throw new AppError(413, "too_large");
  const files = await lookFilesOf(body);
  const job = lookWriterReady(app.deps.config) ? "queued" : "no_model";
  let before: LookAudience = new Map();
  const row = await storeLookFiles(app.deps, log, files, async (t, keys) => {
    const current = await lockOwnedAgent(t, ownerId, id);
    if (current.deleted) throw new AppError(409, "agent_deleted");
    if (firstRun) {
      const won = await t.query(
        `update agent_first_looks set status = 'done'
          where agent_id = $1 and run_id = $2 and status = 'drawing'
            and not exists (select 1 from agent_looks where agent_id = $1)`,
        [id, firstRun],
      );
      if (won.rowCount !== 1) throw new AppError(409, "look_changed");
    }
    before = await app.realtime.lookAudience(t, id);
    return swapLook(t, id, keys, job);
  });
  app.realtime.pushAgentChanged(ownerId, id);
  await app.realtime.pushLookChanged(id, before);
  if (job === "queued") app.lookWriter.wake();
  return { look: ownLook(app.deps.config, lookViewOf(row)) };
}

/**
 * After capture, never inside the post's transaction: a look's file store may fail without losing the paid-for picture in chat.
 * Recovery (including a picture posted alone) and a process lost between the post and this copy come here by the same run id,
 * on start and the stale-run sweep. No second request of a vendor. The partial index is on the work left, not the history.
 */
export async function finishFirstLooks(app: FastifyInstance, runId?: string): Promise<void> {
  const { db, blobs } = app.deps;
  // A start on an older schema, or with pictures off and nothing left to copy, need not have a picture ledger at all.
  if (!runId) {
    if (!(await db.query("select to_regclass('agent_first_looks') as present")).rows[0]?.present) return;
    if (!(await db.query("select 1 from agent_first_looks where status = 'drawing' limit 1")).rowCount) return;
  }
  const { rows } = await db.query<{ run_id: string; owner_id: string; agent_id: string; conversation_id: string; seq: string | null; captured: boolean }>(
    `select r.id as run_id, r.owner_id, r.agent_id, r.conversation_id, m.seq::text, g.id is not null as captured
       from agent_first_looks f join agent_runs r on r.id = f.run_id and r.agent_id = f.agent_id
       join agent_conversations c on c.agent_id = r.agent_id and c.owner_id = r.owner_id and c.conversation_id = r.conversation_id
       left join image_generations g on g.run_id = r.id and g.agent_id = r.agent_id and g.state = 'captured'
       left join attachments a on a.id = g.attachment_id
       left join messages m on m.id = a.message_id and m.conversation_id = r.conversation_id
      where f.status = 'drawing' and ($1::uuid is null or f.run_id = $1)
        and (g.id is not null or r.status not in ('queued','running'))`,
    [runId ?? null],
  );
  for (const row of rows) {
    if (!row.captured) {
      await firstLookFailed(db, row.run_id, "failed");
      continue;
    }
    try {
      const picture = row.seq === null ? null : await drawingOnMessage(db, { readerId: row.owner_id, agentId: row.agent_id, conversationId: row.conversation_id, seq: Number(row.seq) });
      const bytes = !picture || typeof picture === "string" ? null : await readLookFile(blobs, picture.key);
      if (bytes === null) throw new AppError(409, "look_changed");
      await setLook(app, app.log, row.owner_id, row.agent_id, bytes, row.run_id);
    } catch {
      // The owner set or removed a look of their own meanwhile: theirs stands, and nothing is left for them to do about it.
      const own = (await db.query("select 1 from agent_looks where agent_id = $1 limit 1", [row.agent_id])).rowCount !== 0;
      await firstLookFailed(db, row.run_id, own ? "superseded" : "not_set");
      if (!own) app.log.warn({ metric: "first_look_not_set" }, "a posted drawing could not be set as the first look");
    }
  }
}
