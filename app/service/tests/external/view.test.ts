import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { ASKED_ONLY, cutAt, ENVELOPE_MAX_BYTES, NO_MARK_ECHO, project, renderEnvelope, renderTurns, type PlanView } from "../../src/agents/external/view.ts";
import { heldDigest, prefixDigest } from "../../src/agents/external/sessions.ts";
import { buildContext, fileKey, type LoadedContext } from "../../src/agents/context.ts";
import { filesOf, minimalTokens, NOT_SHOWN_MARK, notShownSuffix, type ContextEntry } from "../../src/agents/runtime/context.ts";
import { NO_TOOLS } from "../../src/agents/runtime/prompt.ts";
import type { BlobStore } from "../../src/attachments/blob.ts";
import type { Downloadable } from "../../src/attachments/store.ts";
import { IMAGE_TOKENS } from "../../src/metering/prices.ts";
import type { Place } from "../../src/social/place.ts";

/**
 * External Agents, task S5 (design §3.1, §3.2, §4.3): the renderer RENDERS the plan, never computes it. Every fixture here is a real
 * `buildContext` over a `LoadedContext` (the plan's own pure code), and what is asserted is the envelope: the fresh history is the plan's
 * own turns written by the one serializer (`renderTurns`, which the parity test applies to the in-site call too); an attachment the plan
 * offered is a ref that names the very attachment it showed (never another of the same name it left out); text files travel inline while
 * the envelope stays within 896 KiB, the oldest first made refs; `asked` repeats the calls the run answers; the site's tool sentence gives
 * way to the run token's.
 */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");
const PNG2 = Buffer.concat([PNG, Buffer.from([0])]);
const quiet = { error: () => {} };
const SYSTEM = `你是「阿默」。\n${NO_TOOLS}\n\nPERSONA 说到“${NO_TOOLS}”时照抄。`;

function memoryBlobs(files: Record<string, Buffer>): BlobStore {
  return {
    put: async () => ({ size: 0 }),
    delete: async () => {},
    get: async (key) => {
      const b = files[key];
      if (!b) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return Readable.from([b]);
    },
  };
}

interface Att {
  id: string;
  name: string;
  mime: string;
  data: Buffer;
}
const image = (id: string, name: string, data = PNG): Att => ({ id, name, mime: "image/png", data });
const textFile = (id: string, name: string, text: string): Att => ({ id, name, mime: "text/plain", data: Buffer.from(text, "utf8") });

const user = (text: string, att?: Att, pinned = false): ContextEntry => ({
  role: "user",
  text,
  attachment: att ? { id: att.id, name: att.name, image: att.mime.startsWith("image/") } : null,
  ...(pinned ? { pinned: true as const } : {}),
});
const agent = (text: string): ContextEntry => ({ role: "assistant", text, attachment: null });

/** A plan: the plan's own `buildContext` over these entries, places and attachments, at `budget`. */
async function plan(
  entries: ContextEntry[],
  places: number[],
  atts: Att[],
  o: { budget?: number; place?: Place; mark?: string | null; mayAsk?: boolean; vision?: boolean } = {},
): Promise<PlanView> {
  // (Catch-up merge, 2026-12-07: the plan looks a file up by its message's seq and its id — context.ts `fileKey` — and reads the seq from
  // the entry's `source`; each entry with a file is given its place as its source, and its record is keyed so.)
  entries = entries.map((e, i) => (filesOf(e).length > 0 ? { ...e, source: { seq: places[i]!, senderId: "sender" } } : e));
  const byId = new Map(atts.map((a) => [a.id, a]));
  const attachments = new Map<string, Downloadable>(
    entries.flatMap((e, i) =>
      filesOf(e).flatMap((f) => {
        const a = byId.get(f.id);
        return a ? [[fileKey(places[i]!, a.id), { blobKey: `blob-${a.id}`, name: a.name, size: a.data.length, mime: a.mime, inline: a.mime.startsWith("image/") }] as [string, Downloadable]] : [];
      }),
    ),
  );
  const loaded: LoadedContext = {
    system: { text: SYSTEM, rest: SYSTEM, passage: "" },
    speakers: [],
    mark: o.mark ?? null,
    budget: o.budget ?? 50_000,
    planRatio: 1,
    entries,
    places,
    attachments,
    topicStart: 0,
    leftOut: null,
    summary: null,
    refs: null,
  };
  const blobs = memoryBlobs(Object.fromEntries(atts.map((a) => [`blob-${a.id}`, a.data])));
  const context = await buildContext(blobs, loaded, { vision: o.vision ?? true, pdf: true }, quiet);
  return { system: SYSTEM, messages: context.messages, mark: o.mark ?? null, loaded, context, place: o.place ?? "own", mayAsk: o.mayAsk ?? false };
}

/** An album (two files or more) of the person's, at `seq`. */
const album = (text: string, atts: Att[], lead?: string): ContextEntry => ({
  role: "user",
  text,
  ...(lead === undefined ? {} : { lead }),
  attachments: atts.map((a) => ({ id: a.id, name: a.name, image: a.mime.startsWith("image/") })),
});

const fresh = { resume: false as const, epoch: 1 };

describe("the fresh history is the plan's own turns (§3.1: render, never compute)", () => {
  it("is renderTurns of the plan's messages — the one serializer — and an image the plan showed is a ref naming that attachment", async () => {
    const photo = image("att-photo", "photo.png");
    const p = await plan([user("早上好"), agent("早！"), user("看看这张", photo)], [3, 3, 5], [photo]);
    const view = project(p);
    const out = renderEnvelope(view, { asked: [5], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.envelope.history).toEqual(renderTurns(p.messages, view.refs));
    expect(out.envelope.new).toBeNull();
    const last = out.envelope.history!.at(-1)!;
    expect(last.role).toBe("user");
    const ref = last.parts.find((x) => x.type === "attachment");
    if (!ref || ref.type !== "attachment") throw new Error("no ref");
    expect(ref.kind).toBe("image");
    expect(out.served.get(ref.ref)).toMatchObject({ attachmentId: "att-photo", kind: "image", mime: "image/png" });
    // The envelope lists the plan's refs, nothing it showed only by name.
    expect(out.envelope.refs.map((r) => r.ref)).toEqual([ref.ref]);
    expect(out.envelope.header).toEqual({ mark: null, place: "own" });
  });

  it("an image shown only by its name (a profile without vision) is its label, and nothing is served", async () => {
    const photo = image("att-photo", "photo.png");
    const p = await plan([user("看看这张", photo)], [5], [photo], { vision: false });
    const out = renderEnvelope(project(p), { asked: [5], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.envelope.history).toEqual([{ role: "user", parts: [{ type: "text", text: "看看这张" }, { type: "text", text: "[图片：photo.png]" }] }]);
    expect(out.served.size).toBe(0);
    expect(out.envelope.refs).toEqual([]);
  });

  it("an older image OF THE SAME NAME that the budget left out is never served in place of the one shown", async () => {
    const old = image("att-old", "image.png", PNG2);
    const shown = image("att-new", "image.png");
    const entries = [user("", old), agent("收到".repeat(1_000)), user("", shown)];
    // Room for the newest message and its picture only.
    const budget = minimalTokens(entries[2]!) + IMAGE_TOKENS + 1;
    const p = await plan(entries, [3, 3, 6], [old, shown], { budget });
    expect(p.messages).toHaveLength(1);
    const out = renderEnvelope(project(p), { asked: [6], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect([...out.served.values()].map((s) => s.attachmentId)).toEqual(["att-new"]);
    expect(project(p).entries.map((e) => e.place)).toEqual([6]);
  });

  it("past what fits only an assignment's PINNED call is shown: its picture is served, never an unpinned older one of the same name", async () => {
    const pinnedPic = image("att-pinned", "image.png");
    const loose = image("att-loose", "image.png", PNG2);
    const entries = [user("CALL-1", pinnedPic, true), user("", loose), agent("长".repeat(200_000)), user("CALL-2", undefined, true)];
    const p = await plan(entries, [2, 3, 3, 4], [pinnedPic, loose], { place: "group", mark: "k7f" });
    const view = project(p);
    expect(view.entries.map((e) => e.place)).toEqual([2, 4]);
    const out = renderEnvelope(view, { asked: [2, 4], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect([...out.served.values()].map((s) => s.attachmentId)).toEqual(["att-pinned"]);
    expect(out.envelope.header).toEqual({ mark: "k7f", place: "group" });
  });
});

describe("text files travel inline while the envelope stays within 896 KiB (§3.2)", () => {
  const notes = textFile("att-notes", "notes.txt", "OLD-FILE ".repeat(400));
  const plan2 = textFile("att-plan", "plan.txt", "NEW-FILE ".repeat(400));
  const entries = [user("先看这个", notes), agent("好"), user("再看这个", plan2)];

  it("inline, as the plan shows them, when they fit", async () => {
    const p = await plan(entries, [2, 2, 4], [notes, plan2]);
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.bytes).toBeLessThanOrEqual(ENVELOPE_MAX_BYTES);
    expect(out.envelope.history).toEqual(renderTurns(p.messages));
    expect(JSON.stringify(out.envelope.history)).toContain("OLD-FILE");
    // Both are still the run's refs (read_attachment may serve them), named by what the plan showed.
    expect([...out.served.values()].map((s) => s.attachmentId).sort()).toEqual(["att-notes", "att-plan"]);
  });

  it("past the limit the OLDEST is made a ref first; the newest stays inline", async () => {
    const p = await plan(entries, [2, 2, 4], [notes, plan2]);
    const whole = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null });
    if (!whole.ok) throw new Error("too large");
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null, maxBytes: whole.bytes - 100 });
    if (!out.ok) throw new Error("too large");
    const text = JSON.stringify(out.envelope.history);
    expect(text).not.toContain("OLD-FILE");
    expect(text).toContain("NEW-FILE");
    const demoted = out.envelope.history!.flatMap((t) => t.parts).find((x) => x.type === "attachment");
    expect(demoted).toMatchObject({ type: "attachment", kind: "text", name: "notes.txt" });
    expect(out.served.get((demoted as { ref: string }).ref)?.attachmentId).toBe("att-notes");
  });

  it("an envelope too large even with every file a ref is refused, never sent cut", async () => {
    const p = await plan(entries, [2, 2, 4], [notes, plan2]);
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null, maxBytes: 200 });
    expect(out).toMatchObject({ ok: false, reason: "too_large" });
  });
});

describe("asked (§2.3, §4.3): exactly the calls the run answers, repeated", () => {
  it("names the entries of the asked seqs — a file's content not repeated, its ref instead", async () => {
    const doc = textFile("att-doc", "doc.txt", "DOC-BODY");
    const p = await plan([user("B 的问题"), user("A 的问题", doc), agent("嗯"), user("A 又问")], [2, 3, 3, 6], [doc]);
    const out = renderEnvelope(project(p), { asked: [3, 6], session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.envelope.asked.map((a) => a.place)).toEqual([3, 6]);
    expect(out.envelope.asked[0]!.parts[0]).toEqual({ type: "text", text: "A 的问题" });
    expect(out.envelope.asked[0]!.parts[1]).toMatchObject({ type: "attachment", kind: "text", name: "doc.txt" });
    expect(JSON.stringify(out.envelope.asked)).not.toContain("DOC-BODY");
    expect(JSON.stringify(out.envelope.asked)).not.toContain("B 的问题");
  });

  it("an errand's run is asked its loader's instruction turn", async () => {
    const p = await plan([user("OPENING-INSTRUCTION 帮我问问")], [9], []);
    const out = renderEnvelope(project(p), { asked: "instruction", session: fresh, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.envelope.asked).toEqual([{ place: 9, parts: [{ type: "text", text: "OPENING-INSTRUCTION 帮我问问" }] }]);
  });
});

describe("the site's tool sentence gives way to the run token's tools (§4.3)", () => {
  it("the first NO_TOOLS only — a persona quoting it keeps it; none given, the system text is the plan's", async () => {
    const p = await plan([user("hi")], [1], []);
    expect(project(p).system).toBe(SYSTEM);
    const system = project(p, { tools: "RUN-TOKEN-TOOLS" }).system;
    expect(system).toBe(SYSTEM.replace(NO_TOOLS, "RUN-TOKEN-TOOLS"));
    expect(system).toContain(`“${NO_TOOLS}”`);
  });
});

describe("the prefix the session holds (§3.4)", () => {
  it("is cut at prefix_upto, the Agent's own answers at its end belonging to the session; what follows is `new`", async () => {
    const before = project(await plan([user("一"), agent("1"), user("二")], [1, 1, 3], []));
    const after = project(await plan([user("一"), agent("1"), user("二"), agent("2"), user("三")], [1, 1, 3, 3, 5], []));
    expect(prefixDigest(after, 3)).toBe(heldDigest(before, ["2"])!.digest);
    expect(prefixDigest(after, 3)).not.toBe(heldDigest(before, ["2，还有更多"])!.digest);
    const cut = cutAt(after, 3);
    expect(cut.next.map((e) => e.place)).toEqual([5]);
    const out = renderEnvelope(after, { asked: [5], session: { resume: true, epoch: 1, upto: 3 }, choice: null });
    if (!out.ok) throw new Error("too large");
    expect(out.envelope.history).toBeNull();
    expect(out.envelope.new).toEqual([{ role: "user", parts: [{ type: "text", text: "三" }] }]);
  });

  it("differs when an entry was edited, the system text changed or the window slid", async () => {
    const base = project(await plan([user("一"), agent("1"), user("二")], [1, 1, 3], []));
    const edited = project(await plan([user("一（改）"), agent("1"), user("二")], [1, 1, 3], []));
    const slid = project(await plan([agent("1"), user("二")], [1, 3], []));
    const other = { ...base, system: `${base.system}\n新的笔记` };
    expect(prefixDigest(edited, 3)).not.toBe(prefixDigest(base, 3));
    expect(prefixDigest(slid, 3)).not.toBe(prefixDigest(base, 3));
    expect(prefixDigest(other, 3)).not.toBe(prefixDigest(base, 3));
  });
});

describe("fix round 1 (S5 review, BLOCK findings)", () => {
  it("F1: the owner chose owner_words — a group's or a social plan that planning did not narrow is refused, never offered; their own conversation, or a plan narrowed by planning, is rendered", async () => {
    const g = await plan([user("MIA 的话"), user("主人的话")], [2, 3], [], { place: "group", mark: "k7f" });
    expect(renderEnvelope(project(g), { asked: [3], session: fresh, choice: "owner_words" })).toMatchObject({ ok: false, reason: "owner_words" });
    const s = await plan([user("对方 Agent 的话")], [2], [], { place: "social" });
    expect(renderEnvelope(project(s), { asked: [2], session: fresh, choice: "owner_words" })).toMatchObject({ ok: false, reason: "owner_words" });
    expect(renderEnvelope(project(g), { asked: [3], session: fresh, choice: "all" }).ok).toBe(true);
    expect(renderEnvelope(project(g), { asked: [3], session: fresh, choice: null }).ok).toBe(true);
    const own = await plan([user("主人的话")], [3], []);
    expect(renderEnvelope(project(own), { asked: [3], session: fresh, choice: "owner_words" }).ok).toBe(true);
    expect(renderEnvelope(project({ ...g, ownerWordsOnly: true }), { asked: [3], session: fresh, choice: "owner_words" }).ok).toBe(true);
  });

  it("F2: an image's ref in `refs` carries only ref, kind and MIME — never its filename", async () => {
    const photo = image("att-photo", "张三的身份证.png");
    const p = await plan([user("看看", photo)], [5], [photo]);
    const out = renderEnvelope(project(p), { asked: [5], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect(out.envelope.refs).toEqual([{ ref: expect.any(String), kind: "image", mime: "image/png" }]);
    expect(JSON.stringify(out.envelope)).not.toContain("张三的身份证");
    expect(out.served.get(out.envelope.refs[0]!.ref)).toMatchObject({ attachmentId: "att-photo", name: "张三的身份证.png" });
  });

  it("F3: two identical uploads are two refs, each serving its own attachment", async () => {
    const a = image("att-a", "a.png");
    const b = image("att-b", "b.png");
    const p = await plan([user("", a), agent("好"), user("", b)], [2, 2, 4], [a, b]);
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    const refs = out.envelope.history!.flatMap((t) => t.parts).filter((x) => x.type === "attachment").map((x) => (x as { ref: string }).ref);
    expect(refs).toHaveLength(2);
    expect(new Set(refs).size).toBe(2);
    expect(refs.map((r) => out.served.get(r)?.attachmentId)).toEqual(["att-a", "att-b"]);
  });

  it("F3: a person's pasted copy of a file's text stays their words; only the file itself is made a ref", async () => {
    const doc = textFile("att-doc", "doc.txt", "DOC-BODY ".repeat(400));
    const probe = await plan([user("看", doc)], [4], [doc]);
    const fileText = probe.messages.flatMap((m) => m.parts).find((x) => x.type === "text" && x.text.startsWith("[文件：doc.txt]\n")) as { text: string };
    const p = await plan([user(fileText.text), agent("好"), user("看", doc)], [2, 2, 4], [doc]);
    const whole = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null });
    if (!whole.ok) throw new Error(whole.reason);
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null, maxBytes: whole.bytes - 100 });
    if (!out.ok) throw new Error(out.reason);
    const parts = out.envelope.history!.flatMap((t) => t.parts);
    const [pasted, file] = [parts[0], parts.at(-1)];
    expect(pasted).toEqual({ type: "text", text: fileText.text });
    expect(file).toMatchObject({ type: "attachment", kind: "text", name: "doc.txt" });
    expect(out.served.get((file as { ref: string }).ref)?.attachmentId).toBe("att-doc");
  });

  it("F6: an asked call the plan did not load is never dropped silently: refused, the missing seqs named; the system text says only `asked` is to be answered", async () => {
    const p = await plan([user("一"), user("二")], [2, 3], []);
    expect(renderEnvelope(project(p), { asked: [1, 3], session: fresh, choice: null })).toMatchObject({ ok: false, reason: "asked_unseen", seqs: [1] });
    const out = renderEnvelope(project(p), { asked: [3], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect(out.envelope.system).toBe(`${SYSTEM}\n\n${ASKED_ONLY}`);
    expect(ASKED_ONLY).toContain("要回答的消息");
  });

  it("EXT-MARK-ECHO: a marked run (group or social) carries NO_MARK_ECHO after ASKED_ONLY; an unmarked run (own) does not", async () => {
    const g = await plan([user("〔k7f2ab 阿哲｜群成员〕你好")], [2], [], { place: "group", mark: "k7f2ab" });
    const s = await plan([user("〔k7f2ab 阿哲｜对方〕你好")], [2], [], { place: "social", mark: "k7f2ab" });
    const own = await plan([user("你好")], [2], [], { place: "own", mark: null });
    const gOut = renderEnvelope(project(g), { asked: [2], session: fresh, choice: null });
    const sOut = renderEnvelope(project(s), { asked: [2], session: fresh, choice: null });
    const ownOut = renderEnvelope(project(own), { asked: [2], session: fresh, choice: null });
    if (!gOut.ok || !sOut.ok || !ownOut.ok) throw new Error("unexpected render failure");
    expect(gOut.envelope.system).toBe(`${SYSTEM}\n\n${ASKED_ONLY}\n${NO_MARK_ECHO}`);
    expect(sOut.envelope.system).toBe(`${SYSTEM}\n\n${ASKED_ONLY}\n${NO_MARK_ECHO}`);
    expect(ownOut.envelope.system).toBe(`${SYSTEM}\n\n${ASKED_ONLY}`);
    expect(ownOut.envelope.system).not.toContain(NO_MARK_ECHO);
    expect(NO_MARK_ECHO).toContain("〔名字｜身份〕");
    expect(NO_MARK_ECHO).toContain("文件和引用的编号不在此列");
    expect(NO_MARK_ECHO).toContain("别人看不到");
    expect(NO_MARK_ECHO).toContain("不要给名字加〔〕");
  });

  it("F7: what the envelope carries inline is counted for the run's allowance (characters and bytes); a file made a ref counts nothing", async () => {
    const body = "文件内容".repeat(500);
    const doc = textFile("att-doc", "doc.txt", body);
    const p = await plan([user("看", doc)], [4], [doc]);
    const out = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect(out.inline).toEqual({ images: 0, chars: Array.from(body).length, bytes: Buffer.byteLength(body, "utf8") });
    const demoted = renderEnvelope(project(p), { asked: [4], session: fresh, choice: null, maxBytes: out.bytes - 100 });
    if (!demoted.ok) throw new Error(demoted.reason);
    expect(demoted.inline).toEqual({ images: 0, chars: 0, bytes: 0 });
    expect(demoted.demoted).toBe(1);
  });
});

describe("an album is one turn, written from the plan's own stamps (wiring 2026-12-08, EI-1)", () => {
  const a1 = image("a1", "正面.png");
  const a2 = textFile("a2", "说明.txt", "第一行\n第二行");
  const a3 = image("a3", "背面.png", PNG2);

  it("its files in the sender's order — each label, then its content as a ref (a picture) or inline (a text) — then the caption; each ref names its own file", async () => {
    const v = await plan([user("先看这个"), agent("好"), album("这三样你看看", [a1, a2, a3])], [1, 2, 3], [a1, a2, a3]);
    const p = project(v);
    const out = renderEnvelope(p, { asked: [3], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    const turn = out.envelope.history!.at(-1)!;
    expect(turn.role).toBe("user");
    expect(turn.parts.map((x) => (x.type === "text" ? x.text : `${x.kind}:${[...out.served.values()].find((o) => o.ref === x.ref)!.attachmentId}`))).toEqual([
      "[图片：正面.png]",
      "image:a1",
      "[文件：说明.txt]",
      "第一行\n第二行",
      "[图片：背面.png]",
      "image:a3",
      "这三样你看看",
    ]);
    // The one serializer: the history is `renderTurns` of the plan's own messages.
    expect(out.envelope.history).toEqual(renderTurns(v.messages, p.refs));
    expect([...out.served.values()].map((o) => [o.attachmentId, o.kind]).sort()).toEqual([["a1", "image"], ["a2", "text"], ["a3", "image"]]);
    // The album's entry is ONE projected entry with its three files.
    expect(p.entries.at(-1)).toMatchObject({ index: 2, place: 3, role: "user" });
    expect(p.entries.at(-1)!.files.map((o) => o.attachmentId)).toEqual(["a1", "a2", "a3"]);
    // What the envelope carries inline of the run's allowance is the text's own characters (an album's content part has no label line).
    expect(out.inline).toEqual({ images: 0, chars: 7, bytes: Buffer.byteLength("第一行\n第二行", "utf8") });
  });

  it("a file the plan did not show is the plan's own note, and is never served", async () => {
    const v = await plan([album("看图", [a1, a3])], [1], [a1, a3], { vision: false });
    const out = renderEnvelope(project(v), { asked: [1], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    const texts = out.envelope.history![0]!.parts.map((x) => (x.type === "text" ? x.text : "REF"));
    expect(texts).toEqual([`[图片：正面.png]${notShownSuffix("no_vision")}`, `[图片：背面.png]${notShownSuffix("no_vision")}`, "看图"]);
    expect(texts.join("")).not.toContain(NOT_SHOWN_MARK + NOT_SHOWN_MARK);
    expect(out.served.size).toBe(0);
    expect(out.envelope.refs).toEqual([]);
  });

  it("`asked` on an album repeats it as shown: every file by its ref (a text's content never twice), in order, with its caption", async () => {
    const v = await plan([album("这三样你看看", [a1, a2, a3])], [5], [a1, a2, a3]);
    const out = renderEnvelope(project(v), { asked: [5], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect(out.envelope.asked).toHaveLength(1);
    expect(out.envelope.asked[0]!.place).toBe(5);
    const idOf = (ref: string) => [...out.served.values()].find((o) => o.ref === ref)!.attachmentId;
    expect(out.envelope.asked[0]!.parts.map((x) => (x.type === "text" ? x.text : `ref:${idOf(x.ref)}`))).toEqual([
      "[图片：正面.png]",
      "ref:a1",
      "[文件：说明.txt]",
      "ref:a2",
      "[图片：背面.png]",
      "ref:a3",
      "这三样你看看",
    ]);
  });

  it("an asked album the plan loaded but did not show is refused (asked_unseen) — never rebuilt from its row: `asked` is written from the plan's stamps alone (review #15)", async () => {
    const big = "字".repeat(4000);
    const v = await plan([album("旧的一组", [a1, a3], "阿青："), agent("收到"), user(big)], [1, 2, 3], [a1, a3], { budget: minimalTokens({ role: "user", text: big }) + 5 });
    // The plan left the album out whole (no room for its lead and caption): nothing of it — caption, names — may reach the connector.
    expect(renderEnvelope(project(v), { asked: [1, 3], session: fresh, choice: null })).toEqual({ ok: false, reason: "asked_unseen", seqs: [1] });
    const out = renderEnvelope(project(v), { asked: [3], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect(JSON.stringify(out.envelope)).not.toContain("旧的一组");
    expect(JSON.stringify(out.envelope)).not.toContain("正面.png");
  });

  it("two files of one album with the same bytes are two refs, each its own", async () => {
    const twin = image("a9", "正面.png");
    const v = await plan([album("一样的两张", [a1, twin])], [1], [a1, twin]);
    const out = renderEnvelope(project(v), { asked: [1], session: fresh, choice: null });
    if (!out.ok) throw new Error(out.reason);
    expect([...out.served.values()].map((o) => o.attachmentId).sort()).toEqual(["a1", "a9"]);
    expect(new Set(out.envelope.refs.map((r) => r.ref)).size).toBe(2);
  });

  it("a plan without its stamps is refused outright — the view never guesses which entry a part is", async () => {
    const v = await plan([user("你好")], [1], []);
    expect(() => project({ ...v, context: { stamps: [{ at: 0, role: "user", parts: [{ type: "text", text: "别的" }], cut: false, files: [] }] } })).toThrow();
  });
});
