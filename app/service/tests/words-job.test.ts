import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { ERASURE_LIST_KEY, fsBlobStore, newBlobKey } from "../src/attachments/blob.ts";
import { discardBlob, holdBlob, sweepPendingBlobs } from "../src/attachments/pending.ts";
import { lockedFiles, type WordsFiles } from "../src/words/files.ts";
import { foundOpen, forgetLocked, keyOldHashes, lockOldFiles, lockOpenWords, lockWhatIsOpen, openPlaces } from "../src/words/job.ts";
import { buildApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { sendFingerprint } from "../src/messages/send.ts";
import { checkTextKeys } from "../src/words/known.ts";
import { isKeyed, keyed, lockNewWords, parseTextKeys, seal, useTextKeys } from "../src/words/lock.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { holdLocks, someoneWaits } from "./helpers/locks.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/**
 * The job that locks what is open (src/words/job.ts), on a site whose words and files are all from before: while a test runs, the service
 * writes them open, as with `TEXT_SEAL=read`. What people see is the same before and after.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-job-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const files = lockedFiles(fsBlobStore(dir), { lock: false, readable: [ERASURE_LIST_KEY] });
const { app, db } = useApp({ blobs: files, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false, openWords: true });

const said: Array<Record<string, unknown> & { level: string }> = [];
const log = { info: (o: object) => void said.push({ level: "info", ...o }), error: (o: object) => void said.push({ level: "error", ...o }) };
const words = () => lockOpenWords({ db, log });
const keys = async () => (await db.query("select number, words_done_at is not null as words, files_after as after, files_done_at is not null as files from text_keys order by number")).rows;

beforeEach(async () => {
  said.length = 0;
  lockNewWords(false);
  await checkTextKeys(db, true);
});
afterEach(async () => {
  lockNewWords(true);
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  // (The next file starts its service on this very database: a record of another key would stop it.)
  await db.query("delete from text_keys");
});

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
/** The database, but for every statement with `part` in it: as where a page of it is damaged. */
function damaged(part: string): Db {
  type Asked = string | { text: string };
  const refuse = (q: Asked): void => {
    if ((typeof q === "string" ? q : q.text).includes(part)) throw Object.assign(new Error("canary page"), { code: "XX001" });
  };
  return Object.assign(Object.create(db), {
    query: async (q: Asked, values?: unknown[]) => (refuse(q), db.query(q as string, values)),
    tx: (work: Parameters<Db["tx"]>[0]) => db.tx((t) => work({ query: async (q: Asked, values?: unknown[]) => (refuse(q), t.query(q as string, values)) } as never)),
  }) as Db;
}
const errors = () => said.splice(0).filter((l) => l.level === "error");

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

it("a row that cannot be locked is passed over and counted: the rest are locked, the next column too, and it is not called done", async () => {
  const a = await signUp(app, "jobl");
  for (const text of ["one", "canarystuck", "two", "three"]) await note(a, text);
  const conv = await group(app, a, "canaryafter", [await signUp(app, "jobm"), await signUp(app, "jobn")]);
  await db.query("create function stuck() returns trigger language plpgsql as $$ begin raise exception 'refused' using errcode = 'P0042'; end $$");
  await db.query("create trigger stuck before update on owner_notes for each row when (old.text = 'canarystuck') execute function stuck()");
  try {
    said.length = 0;
    expect((await lockOpenWords({ db, log }, 2))["owner_notes.text"]).toBe(3);
    expect(await openPlaces(db)).toEqual(["owner_notes.text"]);
    expect((await db.query("select public.words_open(title) as open from conversations where id = $1", [conv])).rows).toEqual([{ open: false }]);
    expect(said.filter((l) => l.level === "error")).toEqual([{ level: "error", metric: "words_not_locked", column: "owner_notes.text", rows: 1, code: "P0042" }]);
    expect(await words()).toEqual({});
    expect(await keys()).toMatchObject([{ words: false }]);
    expect(JSON.stringify(said)).not.toContain("canary");
  } finally {
    await db.query("drop trigger stuck on owner_notes");
    await db.query("drop function stuck()");
  }
  expect(await words()).toEqual({ "owner_notes.text": 1 });
  await words();
  expect(await keys()).toMatchObject([{ words: true }]);
});

it("a column, the hashes or the files that fail for any reason keep nothing else from being locked, and are said by an error's code alone", async () => {
  const [a, b, c] = [await signUp(app, "jobza1"), await signUp(app, "jobza2"), await signUp(app, "jobza3")];
  await note(a, "canaryleft");
  const conv = await group(app, a, "canaryafter", [b, c]);
  await api(app, a, "POST", `/api/conversations/${conv}/messages`, { text: "canarysaid", clientTxn: "x1" });
  await upload(a, conv, "one.bin", Buffer.from("canarybytes"));
  await db.query("update messages set client_fingerprint = $1 where client_fingerprint is not null", ["a".repeat(64)]);
  said.length = 0;
  const first = await lockWhatIsOpen({ db: damaged("from owner_notes where public.words_open(text) and"), blobs: files, log });
  expect(errors()).toEqual([{ level: "error", metric: "words_not_locked", column: "owner_notes.text", rows: 0, code: "XX001" }]);
  expect([first!.words["conversations.title"], first!.words["owner_notes.text"], first!.files]).toEqual([1, undefined, 1]);
  expect(first!.hashes).toBeGreaterThan(0);
  expect(await openPlaces(db)).toEqual(["owner_notes.text"]);

  await db.query("update messages set client_fingerprint = $1 where client_fingerprint is not null", ["a".repeat(64)]);
  await upload(a, conv, "two.bin", Buffer.from("canarybytes"));
  expect(await lockWhatIsOpen({ db: damaged("as whose, client_fingerprint"), blobs: files, log })).toMatchObject({ words: { "owner_notes.text": 1 }, hashes: 0, files: 1 });
  expect(errors()).toEqual([{ level: "error", metric: "words_job_failed", part: "hashes", code: "XX001" }]);
});

it("a failed look at all columns, a failed count and a failed hash each keep nothing else from being done, and nothing is called done after one", async () => {
  const [a, b, c] = [await signUp(app, "jobzo1"), await signUp(app, "jobzo2"), await signUp(app, "jobzo3")];
  const conv = await group(app, a, "canaryafter", [b, c]);
  await api(app, a, "POST", `/api/conversations/${conv}/messages`, { text: "canarysaid", clientTxn: "x1" });
  await note(a, "canaryleft");
  const both = { "owner_notes.text": 1, "conversations.title": 1 };
  said.length = 0;
  const unseen = damaged("exists (select 1 from owner_notes where public.words_open(text))");
  const look = [{ level: "error", metric: "words_job_failed", part: "look", code: "XX001" }];
  expect(await lockOpenWords({ db: unseen, log })).toMatchObject(both);
  expect(errors()).toEqual(look);
  expect(await openPlaces(db)).toEqual([]);

  // Of two hashes the first fails: the second is made again all the same.
  const plainOne = "a".repeat(64);
  const agent = await mustCreateAgent(app, a);
  const { rows } = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'plugin', 'laptop', 'pk') returning id", [a.id]);
  await db.query("insert into external_desk_turns (connection_id, agent_id, turn, more, session, hash, seqs, ended_at) values ($1, $2, 's1/t1', 0, 's1', $3, '{1,2}', now())", [rows[0]!.id, agent.id, plainOne]);
  await db.query("update messages set client_fingerprint = $1 where client_fingerprint is not null", [plainOne]);
  expect(await keyOldHashes({ db: damaged("as whose, client_fingerprint"), log })).toBe(1);
  expect(errors()).toEqual([{ level: "error", metric: "words_job_failed", part: "hashes", code: "XX001" }]);
  expect((await db.query<{ hash: string }>("select hash from external_desk_turns")).rows).toEqual([{ hash: keyed(agent.id, plainOne) }]);
  await keyOldHashes({ db, log });

  // Nothing is open any more, but the look failed: that is not known.
  await words();
  await db.query("update text_keys set words_done_at = null");
  said.length = 0;
  expect(await lockOpenWords({ db: unseen, log })).toEqual({});
  expect([said.splice(0), (await keys())[0].words]).toEqual([look, false]);
  await words();
  expect((await keys())[0].words).toBe(true);

  // What was forgotten is locked in every column, also when it cannot be counted for the operators' page.
  await note(a, "canaryforgotten");
  await db.query("update conversations set title = $2 where id = $1", [conv, "canaryagain"]);
  expect(await lockOpenWords({ db: damaged("insert into words_found_open"), log })).toEqual(both);
  expect(errors().map((l) => l.column ?? l.part).sort()).toEqual(["conversations.title", "count", "count", "owner_notes.text"]);
  expect(await openPlaces(db)).toEqual([]);
}, 60_000);

it("words are not called locked while a plain hash of them is left", async () => {
  const a = await signUp(app, "jobzh");
  const conv = await group(app, a, "hashes", [await signUp(app, "jobzi"), await signUp(app, "jobzj")]);
  await api(app, a, "POST", `/api/conversations/${conv}/messages`, { text: "hello", clientTxn: "p1" });
  await db.query("update messages set client_fingerprint = $1 where client_fingerprint is not null", ["b".repeat(64)]);
  await words();
  expect(await openPlaces(db)).toEqual([]);
  await words();
  expect([(await keys())[0].words, said.some((l) => l.metric === "words_all_locked")]).toEqual([false, false]);
  await keyOldHashes({ db, log });
  await words();
  expect([(await keys())[0].words, said.some((l) => l.metric === "words_all_locked")]).toEqual([true, true]);
});

it("a file that is not in the store and is still named is counted as missing: it does not hold the job up, and nobody takes it for locked", async () => {
  const [a, b, c] = [await signUp(app, "jobzk"), await signUp(app, "jobzl"), await signUp(app, "jobzm")];
  const conv = await group(app, a, "missing", [b, c]);
  for (const name of ["one.bin", "two.bin"]) await upload(a, conv, name, Buffer.from(name));
  const [lost] = await storedKeys();
  unlinkSync(path.join(dir, lost!));
  // (A picture too: a row that does not say when it was stored.)
  const avatar = newBlobKey("avatar");
  await db.query("update principals set avatar_key = $2 where id = $1", [a.id, avatar]);
  expect(await lockOldFiles({ db, blobs: files, log })).toBe(1);
  expect(said.filter((l) => String(l.metric).startsWith("files_"))).toEqual([
    { level: "info", metric: "files_locked", files: 1 },
    { level: "info", metric: "files_all_locked", missing: 2 },
  ]);
  expect(await keys()).toMatchObject([{ after: "", files: true }]);
});

it("every file is written again under its lock; people download the same bytes, and a new key does it once more", async () => {
  const [a, b, c] = [await signUp(app, "jobf"), await signUp(app, "jobg"), await signUp(app, "jobh")];
  const conv = await group(app, a, "files", [b, c]);
  const bytes = [Buffer.from("canarybytes of the first"), Buffer.alloc(200_000, "canarybytes")];
  const ids = [await upload(a, conv, "one.bin", bytes[0]!), await upload(a, conv, "two.bin", bytes[1]!)];
  const stored = (await db.query<{ k: string }>("select blob_key as k from attachments order by blob_key")).rows.map((r) => r.k);
  const lies = () => stored.map((k) => readFileSync(path.join(dir, k)));
  for (const l of lies()) expect(l.includes("canarybytes")).toBe(true);

  // The store fails at the first file: the second is locked all the same, the first is counted, and nothing is called done.
  const { blobs, asked, failing } = watched();
  failing.add(stored[0]!);
  expect(await lockOldFiles({ db, blobs, log }, 1)).toBe(1);
  expect(asked).toEqual(stored);
  expect(said.filter((l) => l.level === "error")).toEqual([{ level: "error", metric: "files_not_locked", files: 1, code: "Error" }]);
  expect(await keys()).toMatchObject([{ after: "", files: false }]);
  expect(lies().map((l) => l.includes("canarybytes"))).toEqual([true, false]);

  failing.clear();
  expect(await lockOldFiles({ db, blobs, log }, 1)).toBe(1);
  for (const l of lies()) expect(l.includes("canarybytes")).toBe(false);
  for (const [i, id] of ids.entries()) expect((await download(b, id)).equals(bytes[i]!)).toBe(true);
  expect((await db.query("select 1 from pending_blobs")).rowCount).toBe(0);
  expect(await keys()).toMatchObject([{ after: "", files: true }]);

  useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS},2:${Buffer.alloc(32, "second").toString("base64")}`));
  await checkTextKeys(db, true);
  expect(await lockOldFiles({ db, blobs, log })).toBe(2);
  useTextKeys(parseTextKeys(`2:${Buffer.alloc(32, "second").toString("base64")}`));
  for (const [i, id] of ids.entries()) expect((await download(b, id)).equals(bytes[i]!)).toBe(true);
}, 60_000);

/** The files as the job has them: which it asked for, in order, and those the store fails at. */
function watched() {
  const asked: string[] = [];
  const failing = new Set<string>();
  const blobs: WordsFiles = {
    ...files,
    unlocked: async (key) => {
      asked.push(key);
      if (failing.has(key)) throw new Error("the store is away");
      return files.unlocked(key);
    },
  };
  return { blobs, asked, failing };
}
const storedKeys = async () => (await db.query<{ k: string }>("select blob_key as k from attachments order by blob_key")).rows.map((r) => r.k);

it("a pass that was cut off is gone on with from where it stopped, and only a whole one after it says done", async () => {
  const [a, b, c] = [await signUp(app, "jobo"), await signUp(app, "jobp"), await signUp(app, "jobq")];
  const conv = await group(app, a, "files", [b, c]);
  for (const name of ["one.bin", "two.bin"]) await upload(a, conv, name, Buffer.from(name));
  const stored = await storedKeys();
  await db.query("update text_keys set files_after = $1", [stored[0]]);
  const { blobs, asked } = watched();
  expect(await lockOldFiles({ db, blobs, log }, 1)).toBe(1);
  expect(asked).toEqual([stored[1]]);
  expect(await keys()).toMatchObject([{ after: "", files: false }]);
  expect(await lockOldFiles({ db, blobs, log }, 1)).toBe(1);
  expect(await keys()).toMatchObject([{ after: "", files: true }]);
});

it("after the last whole pass each one looks again at what was stored since shortly before it: a version from before may have stored an open file", async () => {
  const [a, b, c] = [await signUp(app, "jobr"), await signUp(app, "jobs"), await signUp(app, "jobt")];
  const conv = await group(app, a, "files", [b, c]);
  await upload(a, conv, "long ago.bin", Buffer.from("long ago"));
  const [old] = await storedKeys();
  const avatar = newBlobKey("avatar");
  await files.put(avatar, Buffer.from("canarypicture"));
  await db.query("update principals set avatar_key = $2 where id = $1", [a.id, avatar]);
  await lockOldFiles({ db, blobs: files, log });
  expect(await keys()).toMatchObject([{ files: true }]);

  await db.query("update attachments set created_at = now() - interval '2 hours'");
  await upload(a, conv, "since.bin", Buffer.from("canarysince"));
  const since = (await storedKeys()).find((k) => k !== old)!;
  const another = newBlobKey("avatar");
  await files.put(another, Buffer.from("canarypicture"));
  await db.query("update principals set avatar_key = $2 where id = $1", [b.id, another]);
  const { blobs, asked, failing } = watched();
  failing.add(since);
  // (A person's row does not say when their picture was stored: each is looked at, once in a process.)
  expect(await lockOldFiles({ db, blobs, log })).toBe(1);
  expect(asked.sort()).toEqual([since, another].sort());
  const doneAt = async () => (await db.query<{ at: Date }>("select files_done_at as at from text_keys")).rows[0]!.at.getTime();
  const before = await doneAt();
  failing.clear();
  asked.length = 0;
  expect(await lockOldFiles({ db, blobs, log })).toBe(1);
  expect(asked).toEqual([since]);
  // (While one failed, the time that everything is known to be locked until stood still.)
  expect(await doneAt()).toBeGreaterThan(before);
  for (const k of [old!, since, avatar, another]) expect(await files.unlocked(k)).toBe(false);
});

/** What the service does when a file goes for good: the row that names it, its record in the same transaction, then the file. */
const remove = async (key: string): Promise<void> => {
  await db.tx(async (t) => {
    await t.query("update attachments set blob_key = $2 where blob_key = $1", [key, newBlobKey("att")]);
    await holdBlob(t, key);
  });
  await discardBlob({ db, blobs: files }, key, { error: () => {} });
};
const there = (key: string): boolean => existsSync(path.join(dir, key));
const held = async () => (await db.query<{ key: string }>("select key from pending_blobs")).rows.map((r) => r.key);

it("a file deleted for good while it is being locked does not come back: the deletion waits for the job, and the job writes nothing that is gone", async () => {
  const [a, b, c] = [await signUp(app, "jobi"), await signUp(app, "jobj"), await signUp(app, "jobk")];
  const conv = await group(app, a, "gone", [b, c]);
  await upload(a, conv, "during.bin", Buffer.from("bytes"));
  const [during] = await storedKeys();
  let deletion: Promise<void> = Promise.resolve();
  let over = false;
  await lockOldFiles({
    db,
    blobs: {
      ...files,
      relock: async (key) => {
        deletion = remove(key).then(() => void (over = true));
        await someoneWaits(db, ["%pending_blobs%"]);
        const did = await files.relock(key);
        expect([did, over, there(key)]).toEqual([true, false, true]);
        return did;
      },
    },
    log,
  });
  await deletion;
  expect([there(during!), await held()]).toEqual([false, []]);

  // Gone between the job's look at the file and its write.
  await upload(a, conv, "before.bin", Buffer.from("bytes"));
  const before = (await storedKeys()).filter((k) => there(k));
  const written: string[] = [];
  await lockOldFiles({
    db,
    blobs: { ...files, unlocked: async (key) => (before.includes(key) ? (await remove(key), true) : files.unlocked(key)), relock: async (key) => (written.push(key), files.relock(key)) },
    log,
  });
  expect([before.length, written, before.map(there)]).toEqual([1, [], [false]]);
  // (The record the job made for it is the sweep's to take, as any other that nothing came of.)
  expect(await held()).toEqual(before);
  await sweepPendingBlobs({ db, blobs: files }, -1000);
  expect(await held()).toEqual([]);
}, 60_000);

it("a job cut off after it wrote leaves the file's record, so a copy that nobody names any more is found by the sweep", async () => {
  const [a, b, c] = [await signUp(app, "jobu"), await signUp(app, "jobv"), await signUp(app, "jobw")];
  const conv = await group(app, a, "cut", [b, c]);
  await upload(a, conv, "cut.bin", Buffer.from("bytes"));
  const [key] = await storedKeys();
  const cut: WordsFiles = { ...files, relock: async (k) => { await files.relock(k); throw new Error("cut off"); } };
  await lockOldFiles({ db, blobs: cut, log });
  expect([there(key!), await held()]).toEqual([true, [key]]);
  await db.query("update attachments set blob_key = $1", [newBlobKey("att")]);
  await sweepPendingBlobs({ db, blobs: files }, -1000);
  expect([there(key!), await held()]).toEqual([false, []]);
});

it("one copy of the service at a time does both; another that finds it at work goes away", async () => {
  const a = await signUp(app, "jobx");
  await note(a, "open");
  const other = holdLocks(db, (t) => t.query("select pg_advisory_xact_lock(hashtextextended('words_job', 0))"));
  await other.pid;
  expect(await lockWhatIsOpen({ db, blobs: files, log })).toBeNull();
  expect(await openPlaces(db)).toContain("owner_notes.text");
  other.release();
  await other.done;
  expect(await lockWhatIsOpen({ db, blobs: files, log })).toMatchObject({ words: { "owner_notes.text": 1 }, files: 0 });
  // (The lock is let go of with the pass, also with one that fails.)
  const noLog = () => { throw new Error("no log"); };
  await expect(lockWhatIsOpen({ db, blobs: files, log: { info: noLog, error: noLog } })).rejects.toThrow("no log");
  expect(await lockWhatIsOpen({ db, blobs: files, log })).toEqual({ words: {}, hashes: 0, files: 0 });
});

it("plain hashes of words are hashed once more with the service's key, and what was sent before is still known when it is sent again", async () => {
  const [a, b, c] = [await signUp(app, "jobya"), await signUp(app, "jobyb"), await signUp(app, "jobyc")];
  const conv = await group(app, a, "again", [b, c]);
  const send = (who: Actor, text: string, clientTxn: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn });
  const first = await send(a, "canaryhash", "h1");
  for (const [who, txn] of [[b, "h2"], [c, "h3"]] as const) await send(who, "canaryhash", txn);
  const plain = sendFingerprint({ text: "canaryhash" });
  const lie = async () => (await db.query<{ who: string; f: string }>("select sender_id as who, client_fingerprint as f from messages where client_fingerprint is not null order by seq")).rows;
  // (With a key of its own for each person: that two of them wrote the same is not to be seen.)
  expect(new Set((await lie()).map((r) => r.f)).size).toBe(3);
  await db.query("update messages set client_fingerprint = $1 where client_fingerprint is not null", [plain]);

  // The plain one is known too, as is another text under the same `clientTxn`.
  const same = async () => [(await send(a, "canaryhash", "h1")).json.message.seq, (await send(a, "another", "h1")).status];
  expect(await same()).toEqual([first.json.message.seq, 409]);
  expect(await keyOldHashes({ db, log }, 2)).toBe(3);
  for (const { who, f } of await lie()) expect([f === plain, isKeyed(f, who, plain), f === keyed(who, plain)]).toEqual([false, true, true]);
  expect(await same()).toEqual([first.json.message.seq, 409]);
  expect(await keyOldHashes({ db, log })).toBe(0);

  // With a new key the hashes of the one before are still known; without that one nothing is.
  const second = `2:${Buffer.alloc(32, "second").toString("base64")}`;
  useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS},${second}`));
  expect((await lie()).map(({ who, f }) => isKeyed(f, who, plain))).toEqual([true, true, true]);
  useTextKeys(parseTextKeys(second));
  expect((await lie()).map(({ who, f }) => isKeyed(f, who, plain))).toEqual([false, false, false]);
});

it("a job told to stop ends between two batches and between two files, and the next one goes on", async () => {
  const [a, b, c] = [await signUp(app, "jobza"), await signUp(app, "jobzb"), await signUp(app, "jobzc")];
  const conv = await group(app, a, "stop", [b, c]);
  for (const name of ["one.bin", "two.bin"]) await upload(a, conv, name, Buffer.from(name));
  for (let i = 0; i < 4; i++) await note(a, `note ${i}`);
  const stop = new AbortController();
  const blobs: WordsFiles = { ...files, relock: async (key) => (stop.abort(), files.relock(key)) };
  expect(await lockOldFiles({ db, blobs, log, stop: stop.signal })).toBe(1);
  expect(await keys()).toMatchObject([{ after: "", files: false }]);
  expect(await lockWhatIsOpen({ db, blobs, log, stop: stop.signal })).toEqual({ words: {}, hashes: 0, files: 0 });
  expect(await openPlaces(db)).toContain("owner_notes.text");
  expect(await lockWhatIsOpen({ db, blobs: files, log })).toMatchObject({ words: { "owner_notes.text": 4 }, files: 1 });
});

it("the service runs it by itself, and not while TEXT_SEAL=read: then it forgets that it was ever done", async () => {
  const a = await signUp(app, "jobzz");
  await note(a, "canaryitself");
  const build = async (sealWords: boolean) => {
    const built = await buildApp({ config: { ...app.deps.config, sealWords }, db, blobs: files }, { answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false, proactive: false, memory: false, agentWorker: false, wordsJob: { initialDelayMs: 1, intervalMs: 20 } });
    await built.ready();
    return built;
  };
  const running = await build(true);
  try {
    await expect.poll(async () => (await keys())[0]?.words, { timeout: 20_000 }).toBe(true);
    expect(await holding("canaryitself")).toEqual([]);
  } finally {
    await running.close();
  }
  const resting = await build(false);
  try {
    expect(await keys()).toMatchObject([{ words: false, files: false, after: "" }]);
    await note(a, "open again");
    await new Promise((r) => setTimeout(r, 100));
    expect(await openPlaces(db)).toEqual(["owner_notes.text"]);
  } finally {
    await resting.close();
  }
}, 60_000);
