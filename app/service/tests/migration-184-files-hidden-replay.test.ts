import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "184_files_hidden_replay";

it("a sync names the files taken out lately, and taking the index back leaves a sync that works and names none", async () => {
  const [a, b] = [await signUp(app, "fh_a"), await signUp(app, "fh_b")];
  const g = await group(app, a, "群聊", [b, await signUp(app, "fh_c")]);
  const sent = await api(app, a, "POST", `/api/conversations/${g}/messages`, { text: "看", clientTxn: "fh1" });
  const { id, seq } = (await db.query("select id::text, seq::int from messages where conversation_id = $1 and seq = $2", [g, sent.json.message.seq])).rows[0];
  await db.query("update messages set body = body || '{\"attachment\": {\"id\": \"f1\", \"inline\": true, \"removed\": true}}'::jsonb where id = $1", [id]);
  await db.query(
    `insert into agent_reports (reporter_id, target_kind, person_id, conversation_id, message_id, reason, handled_at, outcome) values ($1, 'message', $2, $3, $4, 'other', now(), 'hidden')`,
    [b.id, a.id, g, id],
  );
  const removed = async () => {
    const sync = await api(app, b, "GET", "/api/sync");
    expect(sync.status).toBe(200);
    return sync.json.removed;
  };
  expect(await removed()).toEqual([{ conversationId: g, seq, files: ["f1"] }]);
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    // The old schema can still serve a sync while an operator rolls the service back.
    expect(await removed()).toBeUndefined();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await removed()).toHaveLength(1);
  expect(DOWN_REMOVES[NAME]).toMatch(/^184's Down drops only the index/);
}, 120_000);
