import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, migrationNames, migrationsAfter } from "./helpers/migrations.ts";

/**
 * tests/helpers/migrations.ts: the chain read from the folder, so that a migration added to migrations/ (084, 085 from other branches)
 * needs no test edited. On a folder of its own, and on the real one against what the runner applied to this database.
 */
const { db } = useApp({ agentWorker: false });

/** A temporary migrations folder holding `files` (empty); removed by the caller. */
const folder = (files: string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-chain-"));
  for (const f of files) writeFileSync(join(dir, f), "-- Up Migration\n-- Down Migration\n");
  return dir;
};

describe("the migration chain, read from the folder", () => {
  it("orders by numeric prefix as the runner does (not as listed, dotfiles ignored); after, before and last follow the files: adding 084 and 085 moves them with no list edited", () => {
    const dir = folder(["082_proposal_about.sql", "081_message_files.sql", "083_contact_policy_friends.sql", "080_name_changed_at.sql", "9_early.sql", ".gitkeep"]);
    try {
      expect(migrationNames(dir)).toEqual(["9_early", "080_name_changed_at", "081_message_files", "082_proposal_about", "083_contact_policy_friends"]);
      expect(lastMigration(dir)).toBe("083_contact_policy_friends");
      expect(migrationsAfter("081_message_files", dir)).toEqual(["082_proposal_about", "083_contact_policy_friends"]);
      expect(migrationsAfter("083_contact_policy_friends", dir)).toEqual([]);
      expect(migrationBefore("083_contact_policy_friends", dir)).toBe("082_proposal_about");
      expect(migrationBefore("082_proposal_about", dir)).toBe("081_message_files");
      expect(() => migrationsAfter("079_errands", dir)).toThrow(/no migration named 079_errands/);
      expect(() => migrationBefore("9_early", dir)).toThrow(/first migration/);

      // Two more arrive, as files only.
      writeFileSync(join(dir, "085_later.sql"), "");
      writeFileSync(join(dir, "084_next.sql"), "");
      expect(lastMigration(dir)).toBe("085_later");
      expect(migrationsAfter("081_message_files", dir)).toEqual(["082_proposal_about", "083_contact_policy_friends", "084_next", "085_later"]);
      expect(migrationsAfter("083_contact_policy_friends", dir)).toEqual(["084_next", "085_later"]);
      expect(migrationBefore("084_next", dir)).toBe("083_contact_policy_friends");
      // Newest first is how they are taken back.
      expect(migrationsAfter("082_proposal_about", dir).reverse()).toEqual(["085_later", "084_next", "083_contact_policy_friends"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("on the real folder, is exactly what the runner applied to this database, in its order", async () => {
    const applied = (await db.query<{ name: string }>("select name from pgmigrations order by run_on, id")).rows.map((r) => r.name);
    expect(applied).toEqual(migrationNames());
    expect(applied.at(-1)).toBe(lastMigration());
    expect(migrationsAfter(lastMigration())).toEqual([]);
  });
});
