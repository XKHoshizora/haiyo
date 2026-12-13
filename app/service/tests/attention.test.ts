import { describe, expect, test } from "vitest";
import { alertSeatsSql, currentAlertSeatsSql } from "../src/conversations/attention.ts";
import type { Tx } from "../src/db.ts";
import { insertMessage } from "../src/messages/model.ts";

/**
 * Pure unit tests for `conversations/attention.ts` and `insertMessage` (no database): under the
 * conversation lock, `insertMessage` allocates a brand-new seq beyond every ended stay, so it must
 * filter strictly on `ms.left_seq is null` (allowing Postgres to use the partial index
 * `memberships_one_current`) while `alertSeatsSql` keeps the historical `m.seq <= ms.left_seq` branch
 * for fallback announcements of already-stored messages.
 */

describe("alert seat predicates", () => {
  test("insertMessage queries only current stays (ms.left_seq is null) and never scans ended stays", async () => {
    const queries: string[] = [];
    const fakeTx = {
      async query(text: string) {
        queries.push(text);
        return {
          rowCount: 1,
          rows: [
            {
              id: "00000000-0000-4000-8000-0000000000f1",
              conversation_id: "00000000-0000-4000-8000-0000000000c1",
              seq: "5",
              sender_id: "00000000-0000-4000-8000-00000000000a",
              kind: "text",
              body: { text: "hi" },
              client_txn: null,
              created_at: new Date("2026-12-13T00:00:00Z"),
              mentions: null,
              asks_agent: false,
              alert_seats: ["00000000-0000-4000-8000-000000000101"],
            },
          ],
        };
      },
    } as unknown as Tx;

    const stored = await insertMessage(
      fakeTx,
      "00000000-0000-4000-8000-0000000000c1",
      "00000000-0000-4000-8000-00000000000a",
      "text",
      { text: "hi" },
      null,
    );

    expect(stored.alertSeats).toEqual(["00000000-0000-4000-8000-000000000101"]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain(currentAlertSeatsSql);
    expect(queries[0]).toContain("ms.left_seq is null");
    expect(queries[0]).not.toContain("m.seq <= ms.left_seq");
  });

  test("alertSeatsSql keeps the ended-stay fallback branch for already-stored messages", () => {
    expect(alertSeatsSql).toContain("(ms.left_seq is null or m.seq <= ms.left_seq)");
    expect(currentAlertSeatsSql).toContain("ms.left_seq is null");
    expect(currentAlertSeatsSql).not.toContain("m.seq <= ms.left_seq");
  });
});
