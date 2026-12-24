import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError, ATTACHMENT_STATES, albumsUnavailable, attachmentUnavailable, clientTxnReused } from "../src/errors.ts";
import {
  ALBUM_MIN,
  ATTACHMENTS_MAX,
  COVERAGE_REASONS,
  albumHint,
  albumText,
  attachmentCoverageSchema,
  attachmentsOf,
  attachmentsSql,
  coverageWireSchema,
  insertMessage,
  isAlbum,
  wireMessageSchema,
  type AttachmentCoverage,
  type AttachmentRef,
  type CoverageItem,
  type MessageBody,
  type WireAlbum,
} from "../src/messages/model.ts";
import { principalMapSchema } from "../src/messages/principals.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Several attachments in one message, T0 (design 2026-12-01 §2, §4.4, §6.4, §8 S1/S21): the body's album shape, the helpers
 * every reader reaches files through (`attachmentsOf`, `attachmentsSql`, and migration 081's `message_file_names`, which must
 * agree), the legacy reader's hint, the wire's new optional fields (accepted, never required: every old wire still parses
 * unchanged) and the new error codes. Nothing here writes an album through a route: step 0 has none.
 */
const { app, db } = useApp({ agentWorker: false });

const ref = (n: number, extra: Partial<AttachmentRef> = {}): AttachmentRef => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name: `file-${n}.png`,
  size: 100 * n,
  inline: true,
  mime: "image/png",
  ...extra,
});
const one: MessageBody = { text: "看看", attachment: ref(1) };
const album: MessageBody = { text: "这些都是什么文件？", attachments: [ref(3), ref(1), ref(2, { name: "表格.csv", inline: false, mime: "text/csv" })] };

describe("constants and the hint", () => {
  it("an album holds 2 to 10; the hint names the count; a captionless album's text is the hint alone; mention ranges in the caption hold", () => {
    expect([ALBUM_MIN, ATTACHMENTS_MAX]).toEqual([2, 10]);
    expect(albumHint(3)).toBe("（共 3 个附件，刷新页面查看全部）");
    expect(albumText("这些都是什么文件？", 3)).toBe("这些都是什么文件？（共 3 个附件，刷新页面查看全部）");
    expect(albumText("", 10)).toBe("（共 10 个附件，刷新页面查看全部）");
    expect(albumText("@阿默 看", 2).slice(0, 3)).toBe("@阿默");
  });
});

describe("attachmentsOf", () => {
  it("text → none; one file → [attachment]; an album → its list in the sender's order; isAlbum only for the list", () => {
    expect(attachmentsOf({ text: "hi" })).toEqual([]);
    expect(attachmentsOf({})).toEqual([]);
    expect(attachmentsOf(one)).toEqual([ref(1)]);
    expect(attachmentsOf(album).map((a) => a.name)).toEqual(["file-3.png", "file-1.png", "表格.csv"]);
    expect([isAlbum({ text: "hi" }), isAlbum(one), isAlbum(album)]).toEqual([false, false, true]);
  });

  it("the list wins over a singular field (as in attachmentsSql); a list that is not one, or a null file, gives none (no reader meets either)", () => {
    expect(attachmentsOf({ attachments: [ref(2), ref(3)], attachment: ref(1) } as unknown as MessageBody).map((a) => a.id)).toEqual([ref(2).id, ref(3).id]);
    expect(attachmentsOf({ attachments: "nonsense" } as unknown as MessageBody)).toEqual([]);
    expect(attachmentsOf({ attachment: null as unknown as AttachmentRef })).toEqual([]);
  });
});

describe("attachmentsSql and message_file_names, on stored rows", () => {
  it("every shape: the same list as attachmentsOf, and the names joined by \\x1f (null with no file)", async () => {
    const owner = await signUp(app, "ma_owner");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const conv = agent.conversationId;
    const bodies: MessageBody[] = [{ text: "纯文字" }, one, { attachment: ref(4) }, album, { text: "", attachments: [ref(5), ref(6)] }];
    const seqs: number[] = [];
    for (const body of bodies) {
      const m = await db.tx((t) => insertMessage(t, conv, owner.id, body.attachment || body.attachments ? "file" : "text", body, null));
      seqs.push(m.seq);
    }
    const { rows } = await db.query<{ seq: string; files: AttachmentRef[]; names: string | null }>(
      `select m.seq::text, ${attachmentsSql("m")} as files, message_file_names(m.body) as names
         from messages m where m.conversation_id = $1 and m.seq = any($2::bigint[]) order by m.seq`,
      [conv, seqs],
    );
    expect(rows.map((r) => r.files)).toEqual(bodies.map(attachmentsOf));
    expect(rows.map((r) => r.names)).toEqual([null, "file-1.png", "file-4.png", "file-3.png\x1ffile-1.png\x1f表格.csv", "file-5.png\x1ffile-6.png"]);
    // The function the index is built on finds an album by its second name.
    const hit = await db.query<{ seq: string }>("select m.seq::text from messages m where m.conversation_id = $1 and message_file_names(m.body) ilike $2", [conv, "%file-1%"]);
    expect(hit.rows.map((r) => Number(r.seq)).sort()).toEqual([seqs[1], seqs[3]].sort());
  });

  it("malformed bodies, a non-object body, a text and a notice: the three helpers agree, nothing raises, a bad container or element gives no file", async () => {
    const owner = await signUp(app, "ma_bad");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const conv = agent.conversationId;
    const { id: id1, name: name1, size: size1, inline: inline1 } = ref(1);
    const cases: Array<{ kind: "text" | "file" | "system"; body: unknown; ids: string[] }> = [
      // A file is well formed: string id and name, numeric size, boolean inline, mime absent or a string.
      { kind: "file", body: { attachment: { id: id1, name: name1 } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: size1, inline: inline1 } }, ids: [id1] },
      { kind: "file", body: { attachment: { id: id1, name: name1, inline: inline1 } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: "100", inline: inline1 } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: null, inline: inline1 } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: size1 } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: size1, inline: "true" } }, ids: [] },
      { kind: "file", body: { attachment: { id: id1, name: name1, size: size1, inline: 1 } }, ids: [] },
      { kind: "file", body: { attachment: ref(1, { mime: null as unknown as string }) }, ids: [] },
      { kind: "file", body: { attachment: ref(1, { mime: 7 as unknown as string }) }, ids: [] },
      { kind: "file", body: { attachment: { id: 1, name: name1, size: size1, inline: inline1 } }, ids: [] },
      { kind: "file", body: { attachments: [{ id: id1, name: name1 }, ref(7), { ...ref(2), size: "2" }, ref(8), { ...ref(3), inline: null }] }, ids: [ref(7).id, ref(8).id] },
      { kind: "file", body: { attachments: [{ id: id1, name: name1 }, { id: ref(2).id, name: "b.png" }] }, ids: [] },
      { kind: "text", body: { text: "纯文字" }, ids: [] },
      { kind: "system", body: { event: "member_joined", principalId: "p", text: "某人加入了群聊" }, ids: [] },
      { kind: "file", body: { attachments: "bad" }, ids: [] },
      { kind: "file", body: { attachments: { 0: ref(1) } }, ids: [] },
      { kind: "file", body: { attachments: null, attachment: ref(1) }, ids: [] },
      { kind: "file", body: { attachment: null }, ids: [] },
      { kind: "file", body: { attachment: "file-1.png" }, ids: [] },
      { kind: "file", body: { attachment: [ref(1)] }, ids: [] },
      { kind: "file", body: { attachment: { id: ref(1).id, name: 7 } }, ids: [] },
      { kind: "file", body: { attachments: [null, ref(7), "x", 3, [ref(1)], { name: "no-id.png" }, { id: "only-id" }, ref(8)] }, ids: [ref(7).id, ref(8).id] },
      { kind: "file", body: { attachments: [null] }, ids: [] },
      { kind: "file", body: { attachments: [], attachment: ref(1) }, ids: [] },
      { kind: "file", body: "a string body", ids: [] },
      { kind: "file", body: ["attachments", "attachment"], ids: [] },
      { kind: "file", body: 42, ids: [] },
      { kind: "file", body: null, ids: [] },
    ];
    // Stored with SQL, not insertMessage: it refuses some of these shapes (an older row, or a bug elsewhere, could still hold one).
    const seqs: number[] = [];
    for (const c of cases) {
      const { rows } = await db.query<{ seq: string }>(
        `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
         insert into messages (conversation_id, seq, sender_id, kind, body) select $1, next.seq, $2, $3, $4::jsonb from next returning seq::text`,
        [conv, owner.id, c.kind, JSON.stringify(c.body)],
      );
      seqs.push(Number(rows[0]!.seq));
    }
    const { rows } = await db.query<{ files: AttachmentRef[]; names: string | null }>(
      `select ${attachmentsSql("m")} as files, message_file_names(m.body) as names
         from messages m where m.conversation_id = $1 and m.seq = any($2::bigint[]) order by m.seq`,
      [conv, seqs],
    );
    const ts = cases.map((c) => attachmentsOf(c.body as MessageBody));
    expect(ts.map((fs) => fs.map((f) => f.id))).toEqual(cases.map((c) => c.ids));
    expect(rows.map((r) => r.files)).toEqual(ts);
    expect(rows.map((r) => r.names)).toEqual(ts.map((fs) => (fs.length ? fs.map((f) => f.name).join("\x1f") : null)));
    expect(cases.map((c) => isAlbum(c.body as MessageBody))).toEqual(cases.map((c) => c.ids.length >= 2));
  });
});

describe("the wire schema", () => {
  const base = { conversationId: "c", seq: 5, senderId: "p", kind: "file" as const, createdAt: "2026-12-01T00:00:00.000Z" };

  it("an old one-file wire parses unchanged (no new key appears)", () => {
    const old = { ...base, text: "看看", attachment: ref(1), cites: [{ at: 0, kind: "f" as const, ref: { conversationId: "c", seq: 4 } }] };
    expect(wireMessageSchema.parse(old)).toEqual(old);
  });

  it("an album keeps attachments, caption, text, the compatibility attachment, a quote's count, a cite's attachmentId and a reply's coverage", () => {
    const wire = {
      ...base,
      text: albumText("看", 2),
      caption: "看",
      attachments: [ref(1), ref(2)],
      attachment: ref(1),
      replyTo: { seq: 3, visible: true as const, senderId: "p", text: "这些", kind: "file" as const, attachmentName: "file-1.png", attachmentCount: 3 },
      cites: [{ at: 0, kind: "f" as const, ref: { conversationId: "c", seq: 3, attachmentId: ref(2).id } }],
      coverage: { n: 10, shown: 7, truncated: 0, reasons: { pdf_size: 2, read_failed: 1 } },
    };
    expect(wireMessageSchema.parse(wire)).toEqual(wire);
  });

  it("a coverage reason outside the list is refused", () => {
    expect(() => wireMessageSchema.parse({ ...base, text: "", coverage: { n: 2, shown: 1, truncated: 0, reasons: { nope: 1 } } })).toThrow();
  });

  // T4 part 3, item 5: and `not_visible` — a group call's file kept from the model by the asker's line, still its sender's to count.
  // `not_opened` (2026-12-22): a file the Agent's own tool could have read.
  it("the stored record's reasons are the eleven of §6.3, not_visible, the four for a recording (design 2026-12-15), not_opened, and pdf_refused", () => {
    expect([...COVERAGE_REASONS]).toEqual(["budget", "call_bytes", "images_max", "image_size", "image_format", "no_vision", "pdf_size", "no_pdf", "pdf_locked", "pdf_refused", "no_audio", "audio_format", "audio_size", "audio_length", "text_budget", "not_text", "not_opened", "read_failed", "not_visible"]);
  });

  /** A valid album wire, the one every refusal below changes in one place. */
  const albumWire = () => ({ ...base, text: albumText("看", 2), caption: "看", attachments: [ref(1), ref(2)], attachment: ref(1) });

  it("an album wire requires its caption and its compatibility first file, holds 2 to 10 files, and its text is the caption and the hint", () => {
    expect(wireMessageSchema.parse(albumWire())).toEqual(albumWire());
    const ten = Array.from({ length: 10 }, (_, k) => ref(k));
    expect(wireMessageSchema.parse({ ...albumWire(), attachments: ten, attachment: ten[0], text: albumText("看", 10) })).toBeTruthy();
    const { caption: _c, ...noCaption } = albumWire();
    const { attachment: _a, ...noFirst } = albumWire();
    const bad: unknown[] = [
      noCaption,
      noFirst,
      { ...albumWire(), attachments: [ref(1)], text: albumText("看", 1) },
      { ...albumWire(), attachments: [], text: albumText("看", 0) },
      { ...albumWire(), attachments: [...ten, ref(9)], text: albumText("看", 11) },
      { ...albumWire(), attachment: ref(2) },
      { ...albumWire(), text: "看" },
      { ...albumWire(), kind: "text" },
    ];
    for (const b of bad) expect(wireMessageSchema.safeParse(b).success, JSON.stringify(b).slice(0, 120)).toBe(false);
  });

  it("a message that is not an album carries neither attachments nor caption", () => {
    expect(wireMessageSchema.safeParse({ ...base, text: "看看", attachment: ref(1), caption: "看看" }).success).toBe(false);
    expect(wireMessageSchema.safeParse({ ...base, text: "", attachments: [ref(1), ref(2)] }).success).toBe(false);
  });

  it("the album variant's attachment is marked deprecated in the schema; the one-file attachment is not", () => {
    const json = JSON.stringify(z.toJSONSchema(wireMessageSchema, { io: "input", unrepresentable: "any" }));
    const variants = (JSON.parse(json) as { anyOf: Array<{ properties: { attachment: { deprecated?: boolean } } }> }).anyOf;
    expect(variants.map((v) => v.properties.attachment.deprecated ?? false)).toEqual([false, true, false]); // (the third variant is a tap on choice buttons, which carries no file)
  });

  it("a quote's attachmentCount is an album's size: an integer from 2 to 10", () => {
    const quote = (attachmentCount: number) => ({ ...base, text: "x", replyTo: { seq: 3, visible: true as const, senderId: "p", text: "", kind: "file" as const, attachmentName: "a", attachmentCount } });
    expect([2, 10].map((n) => wireMessageSchema.safeParse(quote(n)).success)).toEqual([true, true]);
    expect([0, 1, 0.5, 11].map((n) => wireMessageSchema.safeParse(quote(n)).success)).toEqual([false, false, false, false]);
  });

  // ONE summary per reply (the owner's rule at T4 part 2: the line is quiet and there is one of it): every file of the reader's
  // messages the reply covers, summed — so n is 1 or more, with no top (a reply can cover many messages' files).
  it("wire coverage: ONE object, not a list; integral, non-negative counts that add up to n (1 or more: a single file too, and many messages' files summed), reasons above 0", () => {
    const ok = { n: 4, shown: 1, truncated: 1, reasons: { budget: 2 } };
    expect(coverageWireSchema.safeParse(ok).success).toBe(true);
    expect(coverageWireSchema.safeParse({ ...ok, n: 1, shown: 0, truncated: 0, reasons: { budget: 1 } }).success).toBe(true);
    expect(coverageWireSchema.safeParse({ ...ok, n: 1, shown: 0, truncated: 1, reasons: {} }).success).toBe(true);
    expect(coverageWireSchema.safeParse({ n: 203, shown: 0, truncated: 0, reasons: { budget: 203 } }).success).toBe(true);
    const bad = [
      [ok],
      { ...ok, shown: -1, truncated: 3 },
      { ...ok, shown: 0.5, truncated: 1.5 },
      { ...ok, shown: 2 },
      { ...ok, n: 0, shown: 0, truncated: 0, reasons: {} },
      { ...ok, n: 4.5 },
      { ...ok, shown: 3, reasons: { budget: 0 } },
    ];
    expect(bad.map((c) => coverageWireSchema.safeParse(c).success)).toEqual(bad.map(() => false));
    // Which messages it sums is never said: no seq leaves.
    expect(coverageWireSchema.parse({ ...ok, seq: 3 })).toEqual(ok);
  });

  it("the stored record: an omitted item requires its reason; i is the 1-based place in the message, 1..n in order (n 1 to 10); counts integral", () => {
    const record: AttachmentCoverage = [{ seq: 3, senderId: "p", n: 2, items: [{ i: 1, id: "a", state: "shown" }, { i: 2, id: "b", state: "omitted", reason: "budget" }] }];
    expect(attachmentCoverageSchema.parse(record)).toEqual(record);
    // @ts-expect-error — an omitted item without its reason is not a CoverageItem
    const noReason: CoverageItem = { i: 2, id: "b", state: "omitted" };
    const at = (items: unknown[], n = 2) => attachmentCoverageSchema.safeParse([{ seq: 3, senderId: "p", n, items }]).success;
    expect(at([{ i: 1, id: "a", state: "shown" }, noReason])).toBe(false);
    expect(at([{ i: 1, id: "a", state: "shown" }])).toBe(false);
    expect(at([{ i: 2, id: "b", state: "shown" }, { i: 1, id: "a", state: "shown" }])).toBe(false);
    expect(at([{ i: 0, id: "a", state: "shown" }, { i: 1, id: "b", state: "shown" }])).toBe(false);
    expect(at([{ i: 1, id: "a", state: "omitted", reason: "budget" }], 1)).toBe(true);
    expect(at([], 0)).toBe(false);
    expect(at(Array.from({ length: 11 }, (_, k) => ({ i: k + 1, id: `f${k}`, state: "shown" })), 11)).toBe(false);
  });
});

describe("the album's compatibility first file is compared by value", () => {
  /** `ref(1)` with the same fields in another order. */
  const reordered = (): AttachmentRef => {
    const r = ref(1);
    return { mime: r.mime, inline: r.inline, size: r.size, name: r.name, id: r.id };
  };
  const albumOf = (attachment: AttachmentRef) => ({
    conversationId: "c",
    seq: 5,
    senderId: "p",
    kind: "file" as const,
    text: albumText("看", 2),
    caption: "看",
    attachments: [ref(1), ref(2)],
    attachment,
    createdAt: "2026-12-01T00:00:00.000Z",
  });

  it("equal fields in another key order parse; a field that differs, or a mime on one side only, does not", () => {
    expect(JSON.stringify(reordered())).not.toBe(JSON.stringify(ref(1)));
    expect(wireMessageSchema.safeParse(albumOf(reordered())).success).toBe(true);
    const { mime: _m, ...noMime } = ref(1);
    for (const a of [ref(1, { size: 101 }), ref(1, { inline: false }), ref(1, { name: "x.png" }), ref(1, { mime: "image/jpeg" }), noMime as AttachmentRef]) {
      expect(wireMessageSchema.safeParse(albumOf(a)).success, JSON.stringify(a)).toBe(false);
    }
  });

  it("through Fastify's response schemas of the single message and of the history page: 200, not 500", async () => {
    const fastify = Fastify();
    fastify.setValidatorCompiler(validatorCompiler);
    fastify.setSerializerCompiler(serializerCompiler);
    const api = fastify.withTypeProvider<ZodTypeProvider>();
    const wire = albumOf(reordered());
    // The response schemas of GET /api/conversations/:id/messages/:seq and GET /api/conversations/:id/messages (messages/routes.ts).
    api.get("/one", { schema: { response: { 200: z.object({ message: wireMessageSchema, principals: principalMapSchema }) } } }, async () => ({ message: wire, principals: {} }));
    api.get(
      "/page",
      { schema: { response: { 200: z.object({ messages: z.array(wireMessageSchema), nextBefore: z.number().nullable(), principals: principalMapSchema }) } } },
      async () => ({ messages: [wire], nextBefore: null, principals: {} }),
    );
    try {
      const one = await fastify.inject({ method: "GET", url: "/one" });
      expect(one.statusCode, one.body).toBe(200);
      expect((one.json() as { message: unknown }).message).toEqual(wire);
      const page = await fastify.inject({ method: "GET", url: "/page" });
      expect(page.statusCode, page.body).toBe(200);
      expect((page.json() as { messages: unknown[] }).messages).toEqual([wire]);
    } finally {
      await fastify.close();
    }
  });
});

describe("the stored body: exclusive and bounded", () => {
  it("by type: the one attachment or an album of 2 to 10, never both; a WireAlbum has 2 to 10 files", () => {
    // @ts-expect-error — both fields at once
    const both: MessageBody = { attachment: ref(1), attachments: [ref(2), ref(3)] };
    // @ts-expect-error — an album of one
    const single: MessageBody = { attachments: [ref(2)] };
    // @ts-expect-error — an album of none
    const none: MessageBody = { attachments: [] };
    // @ts-expect-error — an album of eleven
    const eleven: MessageBody = { attachments: [ref(1), ref(2), ref(3), ref(4), ref(5), ref(6), ref(7), ref(8), ref(9), ref(1), ref(2)] };
    const ten: MessageBody = { attachments: [ref(1), ref(2), ref(3), ref(4), ref(5), ref(6), ref(7), ref(8), ref(9), ref(1)] };
    const wire = { conversationId: "c", seq: 1, senderId: "p", kind: "file" as const, text: albumText("", 2), caption: "", attachment: ref(1), createdAt: "x" };
    // @ts-expect-error — an album on the wire with no file
    const emptyWire: WireAlbum = { ...wire, attachments: [] };
    // @ts-expect-error — an album on the wire with one file
    const oneWire: WireAlbum = { ...wire, attachments: [ref(1)] };
    const twoWire: WireAlbum = { ...wire, attachments: [ref(1), ref(2)] };
    void [both, single, none, eleven, emptyWire, oneWire, twoWire];
    const fine: MessageBody[] = [{ attachment: ref(1) }, { attachments: [ref(2), ref(3)] }, ten, { text: "x" }];
    expect(fine.map(isAlbum)).toEqual([false, true, true, false]);
  });

  it("at run time: insertMessage refuses both fields, an album of 0, 1 or 11 files, or one holding a malformed file, before the INSERT", async () => {
    const owner = await signUp(app, "ma_refuse");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const conv = agent.conversationId;
    const seqNow = async () => (await db.query<{ seq: string }>("select seq::text from conversations where id = $1", [conv])).rows[0]!.seq;
    const rows = async () => (await db.query<{ n: string }>("select count(*)::text as n from messages where conversation_id = $1", [conv])).rows[0]!.n;
    const before = [await seqNow(), await rows()];
    const eleven = Array.from({ length: 11 }, (_, k) => ref(k % 10));
    const refused: unknown[] = [
      { attachment: ref(1), attachments: [ref(2), ref(3)] },
      { attachment: ref(1), attachments: [] },
      { attachments: [] },
      { attachments: [ref(1)] },
      { attachments: eleven },
      { attachments: "two" },
      { attachments: [ref(1), null] },
      { attachments: [ref(1), { id: ref(2).id, name: "no-size.png" }] },
    ];
    for (const body of refused) {
      await expect(db.tx((t) => insertMessage(t, conv, owner.id, "file", body as MessageBody, null)), JSON.stringify(body).slice(0, 80)).rejects.toThrow(/insertMessage/);
    }
    expect([await seqNow(), await rows()]).toEqual(before);
    // The shapes it stores: a text, one file, albums of 2 and of 10.
    const ten = Array.from({ length: 10 }, (_, k) => ref(k));
    for (const body of [{ text: "x" }, one, album, { attachments: ten }] as MessageBody[]) {
      await db.tx((t) => insertMessage(t, conv, owner.id, attachmentsOf(body).length ? "file" : "text", body, null));
    }
    expect(Number(await rows())).toBe(Number(before[1]) + 4);
  });
});

describe("the new error codes (unused until step 1)", () => {
  it("attachment_unavailable 400 {ids:[{id, state}]}, albums_unavailable 409, client_txn_reused 409", async () => {
    expect([...ATTACHMENT_STATES]).toEqual(["sent", "expired", "not_yours"]);
    const e = attachmentUnavailable([{ id: "u1", state: "sent" }, { id: "u2", state: "not_yours" }]);
    expect(e).toBeInstanceOf(AppError);
    expect([e.status, e.code, e.details]).toEqual([400, "attachment_unavailable", { ids: [{ id: "u1", state: "sent" }, { id: "u2", state: "not_yours" }] }]);
    expect([albumsUnavailable().status, albumsUnavailable().code]).toEqual([409, "albums_unavailable"]);
    expect([clientTxnReused().status, clientTxnReused().code]).toEqual([409, "client_txn_reused"]);
  });
});
