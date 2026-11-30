import { describe, expect, it } from "vitest";
import { insertMessage } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Several attachments in one message, step 0's promise (design 2026-12-01 §3): a one-file message is BYTE-IDENTICAL on the wire.
 * A fixed fixture of legacy bodies — a file with and without `mime`, a text quoting it (visible quote), a file quoting a message
 * this reader cannot see (hidden quote) and a file quoting a captionless file (visible quote on a one-file message) — is read through the real routes and the real serializer, and the raw response bytes of
 * each message are compared with bytes pinned here (what the code before albums, 7661ca19, sends). No parse, no re-serialise: a
 * changed key order, an added key (even `undefined`-valued ones are dropped, so only a real value shows) or a changed escape fails.
 * Imports only what existed before albums, so this file runs unchanged on that commit.
 */
const { app, db } = useApp({ agentWorker: false });

const CREATED = "2026-12-01T08:00:00.000Z";
const PDF = { id: "0a000000-0000-4000-8000-000000000001", name: "报告 \"终稿\".pdf", size: 123456, inline: false, mime: "application/pdf" };
const OLD = { id: "0a000000-0000-4000-8000-000000000002", name: "老文件.bin", size: 7, inline: false };

describe("a one-file message on the wire: the raw bytes", () => {
  it("with and without mime, a text and a file with a visible quote, a file with a hidden quote: single route and history page alike", async () => {
    const owner = await signUp(app, "golden_owner");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const conv = agent.conversationId;
    const put = async (kind: "text" | "file", body: { text: string; attachment?: typeof OLD; replyToSeq?: number }) => {
      const m = await db.tx((t) => insertMessage(t, conv, owner.id, kind, body, null));
      await db.query("update messages set created_at = $3 where conversation_id = $1 and seq = $2", [conv, m.seq, CREATED]);
      return m.seq;
    };
    const s1 = await put("file", { text: "说明\n第二行", attachment: PDF });
    const s2 = await put("file", { text: "", attachment: OLD });
    const s3 = await put("text", { text: "这份？", replyToSeq: s1 });
    const s4 = await put("file", { text: "回你", attachment: OLD, replyToSeq: 999_999 });
    const s5 = await put("file", { text: "这个呢", attachment: PDF, replyToSeq: s2 });

    const head = (seq: number, kind: string) => `{"conversationId":"${conv}","seq":${seq},"senderId":"${owner.id}","kind":"${kind}",`;
    const pdf = `{"id":"${PDF.id}","name":"报告 \\"终稿\\".pdf","size":123456,"inline":false,"mime":"application/pdf"}`;
    const old = `{"id":"${OLD.id}","name":"老文件.bin","size":7,"inline":false}`;
    const golden: Array<[number, string]> = [
      [s1, `${head(s1, "file")}"text":"说明\\n第二行","attachment":${pdf},"createdAt":"${CREATED}"}`],
      [s2, `${head(s2, "file")}"text":"","attachment":${old},"createdAt":"${CREATED}"}`],
      [
        s3,
        `${head(s3, "text")}"text":"这份？","replyTo":{"seq":${s1},"visible":true,"senderId":"${owner.id}","text":"说明\\n第二行","kind":"file","attachmentName":"报告 \\"终稿\\".pdf"},"createdAt":"${CREATED}"}`,
      ],
      [s4, `${head(s4, "file")}"text":"回你","attachment":${old},"replyTo":{"seq":999999,"visible":false},"createdAt":"${CREATED}"}`],
      [
        s5,
        `${head(s5, "file")}"text":"这个呢","attachment":${pdf},"replyTo":{"seq":${s2},"visible":true,"senderId":"${owner.id}","text":"","kind":"file","attachmentName":"老文件.bin"},"createdAt":"${CREATED}"}`,
      ],
    ];

    for (const [seq, bytes] of golden) {
      const res = await app.inject({ method: "GET", url: `/api/conversations/${conv}/messages/${seq}`, headers: { cookie: owner.cookie } });
      expect(res.statusCode).toBe(200);
      const raw = res.rawPayload;
      const open = Buffer.from('{"message":', "utf8");
      const end = raw.indexOf(Buffer.from(',"principals":', "utf8"));
      expect(raw.subarray(0, open.length).equals(open)).toBe(true);
      expect(raw.subarray(open.length, end).toString("utf8")).toBe(bytes);
      expect(raw.subarray(open.length, end).equals(Buffer.from(bytes, "utf8"))).toBe(true);
    }

    // The history page serialises each the same, in order, as one run of bytes.
    const page = await app.inject({ method: "GET", url: `/api/conversations/${conv}/messages?limit=5`, headers: { cookie: owner.cookie } });
    expect(page.statusCode).toBe(200);
    const run = Buffer.from(golden.map(([, b]) => b).join(","), "utf8");
    expect(page.rawPayload.indexOf(run)).toBeGreaterThan(0);
  }, 60_000);
});
