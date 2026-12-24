import { describe, expect, test } from "vitest";
import type { Queryable } from "../src/db.ts";
import { markRead } from "../src/messages/read.ts";
import { namedMessage } from "../src/push/alert.ts";

/**
 * Pure unit tests (no database) for seat-keyed alert formatting (`push/alert.ts`) and read-badge
 * metadata (`messages/read.ts`): a group started as `agent_social` (`agent_groups`) must format as a
 * group with active mentions and speaking-seat member counts, an `agent_social` pair chat stays inert,
 * and `markRead` returns `role` and `attentionAfterSeq` so the read route skips badge pushes for
 * observers and reads below the attention floor.
 */

const CONV = "00000000-0000-4000-8000-0000000000c1";
const SENDER = "00000000-0000-4000-8000-00000000000a";
const READER = "00000000-0000-4000-8000-00000000000b";
const MSG = "00000000-0000-4000-8000-0000000000f1";

function alertDb({ type, isGroup, title = "研发群", members = 3 }: { type: string; isGroup: boolean; title?: string | null; members?: number | null }) {
  const queries: string[] = [];
  const q: Queryable = {
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("from messages m where m.conversation_id = $1 and m.seq = $2")) {
        return {
          rowCount: 1,
          rows: [
            {
              id: MSG,
              conversation_id: CONV,
              seq: "5",
              sender_id: SENDER,
              kind: "text",
              body: { text: "@bob 看这个" },
              client_txn: null,
              created_at: new Date("2026-12-13T00:00:00Z"),
              mentions: [{ id: READER, start: 0, length: 4 }],
              asks_agent: false,
            },
          ],
        };
      }
      if (sql.includes("from unnest($1::uuid[]) as r (reader_id)")) {
        // Visibility query inside `toWireForReaders`.
        return {
          rowCount: 1,
          rows: [{ reader_id: READER, id: MSG, with_reasoning: false, shown_notes: null, via_model: null, via_reasoning: null, via_points: null, via_proactive: null, via_web: null }],
        };
      }
      if (sql.includes("to_regclass")) {
        return { rowCount: 1, rows: [{ there: true, remarks: true, groups: true }] };
      }
      if (sql.includes("from conversations c") && sql.includes("join principals p")) {
        return {
          rowCount: 1,
          rows: [
            {
              type,
              is_group: isGroup,
              title,
              display_name: "Alice",
              handle: "alice",
              kind: "human",
              owner_name: null,
              remark: null,
              blocked: false,
              sender_avatar: null,
              group_avatar: null,
              members: isGroup ? members : null,
            },
          ],
        };
      }
      if (sql.includes("where p.id = any($2::uuid[])")) {
        return { rowCount: 1, rows: [{ id: READER, name: "阿博" }] };
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as Queryable;
  return { q, queries };
}

describe("push/alert.ts seat-keyed group detection", () => {
  test("an agent_groups conversation (type agent_social) formats as a group with speaking-seat count and active mentions", async () => {
    const { q, queries } = alertDb({ type: "agent_social", isGroup: true, title: "研发群", members: 3 });
    const alert = await namedMessage(q, { siteModels: [] }, READER, CONV, 5, "full");
    expect(alert).toEqual({
      title: "研发群",
      body: "Alice：@阿博 看这个",
      prefix: "Alice：",
      from: { id: SENDER, name: "Alice", avatarKey: null },
      group: { id: CONV, name: "研发群", members: 3, avatarKey: null },
      mention: true,
    });
    const factsSql = queries.find((s) => s.includes("from conversations c") && s.includes("join principals p"))!;
    expect(factsSql).toContain("agent_groups");
    expect(factsSql).toContain("cm.role = 'speaker'");
  });

  test("an agent_social pair chat (not in agent_groups) keeps inert mentions and no group wrapper", async () => {
    const { q } = alertDb({ type: "agent_social", isGroup: false, title: null, members: null });
    const alert = await namedMessage(q, { siteModels: [] }, READER, CONV, 5, "full");
    expect(alert).toEqual({
      title: "Alice",
      body: "@bob 看这个",
      prefix: "",
      from: { id: SENDER, name: "Alice", avatarKey: null },
      group: null,
      mention: false,
    });
  });
});

describe("markRead seat metadata", () => {
  test("returns role and attentionAfterSeq alongside readSeq so the route gates badge corrections on the seat", async () => {
    const queries: string[] = [];
    const q = {
      async query(sql: string) {
        queries.push(sql);
        return {
          rowCount: 1,
          rows: [{ n: "1", read_seq: "8", previous: "4", type: "group", role: "observer", attention_after_seq: "10" }],
        };
      },
    } as unknown as Queryable;
    const res = await markRead(q, READER, CONV, 8);
    expect(res).toEqual({ readSeq: 8, previous: 4, type: "group", role: "observer", attentionAfterSeq: 10 });
    expect(queries[0]).toContain("ms.role");
    expect(queries[0]).toContain("attention_after_seq");
  });
});
