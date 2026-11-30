import { describe, expect, it } from "vitest";
import { AppError, ATTACHMENT_STATES, albumsUnavailable, attachmentUnavailable, clientTxnReused } from "../src/errors.ts";
import {
  ALBUM_MIN,
  ATTACHMENTS_MAX,
  COVERAGE_REASONS,
  albumHint,
  albumText,
  attachmentsOf,
  attachmentsSql,
  insertMessage,
  isAlbum,
  wireMessageSchema,
  type AttachmentCoverage,
  type AttachmentRef,
  type MessageBody,
} from "../src/messages/model.ts";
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
    expect(attachmentsOf({ attachments: [ref(2), ref(3)], attachment: ref(1) }).map((a) => a.id)).toEqual([ref(2).id, ref(3).id]);
    expect(attachmentsOf({ attachments: "nonsense" as unknown as AttachmentRef[] })).toEqual([]);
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
      coverage: [{ seq: 3, n: 10, shown: 7, truncated: 0, reasons: { pdf_size: 2, read_failed: 1 } }],
    };
    expect(wireMessageSchema.parse(wire)).toEqual(wire);
  });

  it("a coverage reason outside the list is refused", () => {
    expect(() => wireMessageSchema.parse({ ...base, text: "", coverage: [{ seq: 1, n: 2, shown: 1, truncated: 0, reasons: { nope: 1 } }] })).toThrow();
  });

  it("the stored record's reasons are the eleven of §6.3", () => {
    expect([...COVERAGE_REASONS]).toEqual(["budget", "call_bytes", "images_max", "image_size", "image_format", "no_vision", "pdf_size", "no_pdf", "text_budget", "not_text", "read_failed"]);
    const record: AttachmentCoverage = [{ seq: 3, senderId: "p", n: 2, items: [{ i: 1, id: "a", state: "shown" }, { i: 2, id: "b", state: "omitted", reason: "budget" }] }];
    expect(record[0]!.items).toHaveLength(2);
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
