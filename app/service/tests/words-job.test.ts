import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { ERASURE_LIST_KEY, fsBlobStore } from "../src/attachments/blob.ts";
import { lockedFiles, type WordsFiles } from "../src/words/files.ts";
import { foundOpen, forgetLocked, lockOldFiles, lockOpenWords, openPlaces } from "../src/words/job.ts";
import { checkTextKeys } from "../src/words/known.ts";
import { parseTextKeys, seal, useTextKeys } from "../src/words/lock.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/**
 * The job that locks what is open (src/words/job.ts), on a site whose words and files are all from before: everything the service writes
 * is still open in this part. What people see is the same before and after.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-job-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const files = lockedFiles(fsBlobStore(dir), { lock: false, readable: [ERASURE_LIST_KEY] });
const { app, db } = useApp({ blobs: files, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false });

const said: Array<Record<string, unknown> & { level: string }> = [];
const log = { info: (o: object) => void said.push({ level: "info", ...o }), error: (o: object) => void said.push({ level: "error", ...o }) };
const words = () => lockOpenWords({ db, log });
const keys = async () => (await db.query("select number, words_done_at is not null as words, files_after as after, files_done_at is not null as files from text_keys order by number")).rows;

beforeEach(async () => {
  said.length = 0;
  await checkTextKeys(db);
});
afterEach(() => useTextKeys(parseTextKeys(TEST_TEXT_KEYS)));

/** The tables where `word` is anywhere in a row as it lies. */
async function holding(word: string): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>("select quote_ident(tablename) as t from pg_tables where schemaname = 'public' order by 1");
  const found: string[] = [];
  for (const { t } of rows) if (((await db.query(`select 1 from ${t} x where strpos(x::text, $1) > 0 limit 1`, [word])).rowCount ?? 0) > 0) found.push(t);
  return found;
}
let sentFiles = 0;
const upload = async (who: Actor, conv: string, name: string, data: Buffer): Promise<string> => {
  const res = await app.inject({ method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename: name, type: "application/octet-stream", data }]) });
  expect(res.statusCode).toBe(201);
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: res.json().id, clientTxn: `f${++sentFiles}` });
  expect(sent.status).toBe(201);
  return res.json().id;
};
const download = async (who: Actor, id: string) => (await app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } })).rawPayload;
const note = (owner: Actor, text: string) => db.query("insert into owner_notes (owner_id, text) values ($1, $2)", [owner.id, text]);
const notes = async () => (await db.query<{ text: string }>("select text from owner_notes order by id")).rows.map((r) => r.text);

it("a site from before: every open word is locked where it lies, nobody reads anything else than before, and only then is the site called converted", async () => {
  const [a, b, c] = [await signUp(app, "joba"), await signUp(app, "jobb"), await signUp(app, "jobc")];
  const conv = await group(app, a, "canarytitle", [b, c]);
  for (const [i, text] of ["canarytext one", "第二句 canarytext"].entries()) expect((await api(app, a, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `t${i}` })).status).toBe(201);
  await upload(a, conv, "canaryfile.bin", Buffer.from("canarybytes"));
  const agent = await mustCreateAgent(app, a, { persona: "canarypersona" });
  expect((await api(app, a, "PUT", `/api/principals/${b.id}/remark`, { remark: "canaryremark" })).status).toBeLessThan(300);
  await note(a, "canarynote");

  const seen = async () => {
    const all = [];
    for (const who of [a, b]) for (const url of [`/api/conversations/${conv}/messages`, "/api/conversations", "/api/social"]) all.push((await api(app, who, "GET", url)).json);
    all.push((await api(app, a, "GET", `/api/agents/${agent.id}`)).json, await notes());
    return JSON.stringify(all);
  };
  const before = await seen();
  for (const word of ["canarytitle", "canarytext", "canaryfile", "canarypersona", "canaryremark", "canarynote"]) expect(before).toContain(word);

  const found = await words();
  expect(Object.keys(found)).toEqual(expect.arrayContaining(["messages.body", "conversations.title", "attachments.name", "agents.persona", "contact_remarks.remark", "owner_notes.text", "mail_outbox.body"]));
  expect(await openPlaces(db)).toEqual([]);
  expect(await seen()).toBe(before);
  for (const word of ["canarytitle", "canarytext", "canaryfile", "canarypersona", "canaryremark", "canarynote"]) expect(await holding(word)).toEqual([]);

  // The pass that converted does not call it done: somebody may have been writing beside it. The next, which finds nothing, does.
  expect((await keys())[0].words).toBe(false);
  expect(await words()).toEqual({});
  expect((await keys())[0].words).toBe(true);
  expect(await foundOpen(db)).toEqual([]);
  expect(said.every((l) => l.level === "info")).toBe(true);
  expect(said.at(-1)).toEqual({ level: "info", metric: "words_all_locked" });
  expect(JSON.stringify(said)).not.toContain("canary");
}, 60_000);

it("words written open after that are locked too, logged as an error by their column alone, and kept for the operators' page for a week", async () => {
  const a = await signUp(app, "jobd");
  await words();
  await words();
  said.length = 0;
  await note(a, "canaryforgotten");
  await note(a, "another");
  expect(await words()).toEqual({ "owner_notes.text": 2 });
  expect(said).toEqual([{ level: "error", metric: "words_found_open", column: "owner_notes.text", rows: 2 }]);
  expect(await holding("canaryforgotten")).toEqual([]);
  await note(a, "again");
  await words();

  expect(await foundOpen(db)).toEqual([{ place: "owner_notes.text", rows: 3, lastAt: expect.any(Date) }]);
  await db.query("update words_found_open set last_at = now() - interval '8 days'");
  expect(await foundOpen(db)).toEqual([]);

  // With `TEXT_SEAL=read` words are written open on purpose: afterwards they are a conversion again, not a mistake.
  await forgetLocked(db);
  said.length = 0;
  await note(a, "on purpose");
  await words();
  expect(said).toContainEqual({ level: "info", metric: "words_locked", column: "owner_notes.text", rows: 1 });
  expect(said.filter((l) => l.level === "error")).toEqual([]);
});

it("goes through a column in batches, leaves a row somebody holds to the next pass, and locks only what is open beside a token", async () => {
  const a = await signUp(app, "jobe");
  for (let i = 0; i < 5; i++) await note(a, `note ${i}`);
  await db.query("insert into owner_notes (owner_id, text) values ($1, $2 || ' and more')", [a.id, seal("locked")]);
  // What nobody can type any more, but could: the lock's own signs.
  await db.query("insert into owner_notes (owner_id, text) values ($1, 'x' || chr(64978) || 'y' || chr(64976) || 'z'), ($1, chr(64978))", [a.id]);
  await db.tx(async (held) => {
    await held.query("select 1 from owner_notes where text = 'note 3' for update");
    expect((await lockOpenWords({ db, log }, 2))["owner_notes.text"]).toBeGreaterThanOrEqual(2);
    expect(await openPlaces(db)).toEqual(["owner_notes.text"]);
  });
  await lockOpenWords({ db, log }, 2);
  expect(await openPlaces(db)).toEqual([]);
  expect((await notes()).sort()).toEqual(["note 0", "note 1", "note 2", "note 3", "note 4", "locked and more", "xyz", " "].sort());
});

it("every file is written again under its lock, from where the last pass stopped; people download the same bytes, and a new key does it once more", async () => {
  const [a, b, c] = [await signUp(app, "jobf"), await signUp(app, "jobg"), await signUp(app, "jobh")];
  const conv = await group(app, a, "files", [b, c]);
  const bytes = [Buffer.from("canarybytes of the first"), Buffer.alloc(200_000, "canarybytes")];
  const ids = [await upload(a, conv, "one.bin", bytes[0]!), await upload(a, conv, "two.bin", bytes[1]!)];
  const stored = (await db.query<{ k: string }>("select blob_key as k from attachments order by blob_key")).rows.map((r) => r.k);
  const lies = () => stored.map((k) => readFileSync(path.join(dir, k)));
  for (const l of lies()) expect(l.includes("canarybytes")).toBe(true);

  // The store fails at the second file: the first is locked, and the next pass goes on behind it.
  const asked: string[] = [];
  let failing = true;
  const blobs: WordsFiles = {
    ...files,
    relock: async (key) => {
      asked.push(key);
      if (failing && key === stored[1]) throw new Error("the store is away");
      return files.relock(key);
    },
  };
  await expect(lockOldFiles({ db, blobs, log }, 1)).rejects.toThrow("the store is away");
  expect(await keys()).toMatchObject([{ after: stored[0], files: false }]);
  failing = false;
  asked.length = 0;
  expect(await lockOldFiles({ db, blobs, log }, 1)).toBe(1);
  expect(asked).toEqual([stored[1]]);
  for (const l of lies()) expect(l.includes("canarybytes")).toBe(false);
  for (const [i, id] of ids.entries()) expect((await download(b, id)).equals(bytes[i]!)).toBe(true);

  // Done is said only of a whole pass that had none to lock; after it no file is asked for.
  expect(await keys()).toMatchObject([{ after: "", files: false }]);
  expect(await lockOldFiles({ db, blobs, log })).toBe(0);
  expect(await keys()).toMatchObject([{ after: "", files: true }]);
  asked.length = 0;
  expect(await lockOldFiles({ db, blobs, log })).toBe(0);
  expect(asked).toEqual([]);

  useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS},2:${Buffer.alloc(32, "second").toString("base64")}`));
  await checkTextKeys(db);
  expect(await lockOldFiles({ db, blobs, log })).toBe(2);
  useTextKeys(parseTextKeys(`2:${Buffer.alloc(32, "second").toString("base64")}`));
  for (const [i, id] of ids.entries()) expect((await download(b, id)).equals(bytes[i]!)).toBe(true);
}, 60_000);

it("a file deleted for good while it was being written again does not come back", async () => {
  const [a, b, c] = [await signUp(app, "jobi"), await signUp(app, "jobj"), await signUp(app, "jobk")];
  const conv = await group(app, a, "gone", [b, c]);
  await upload(a, conv, "gone.bin", Buffer.from("bytes"));
  const { k } = (await db.query<{ k: string }>("select blob_key as k from attachments")).rows[0]!;
  const blobs: WordsFiles = {
    ...files,
    relock: async (key) => {
      const did = await files.relock(key);
      await db.query("update attachments set blob_key = 'att-another' where blob_key = $1", [key]);
      return did;
    },
  };
  await lockOldFiles({ db, blobs, log });
  expect(() => readFileSync(path.join(dir, k))).toThrow(/ENOENT/);
});
