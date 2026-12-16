import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runMigrations, DOWN_REMOVES, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Fix round 1, I5: `migrate:down --name` is safe by default. It undoes only the LAST migration applied (the name must be it), says
 * what that migration's Down removes, and refuses unless the operator confirms the loss (`--i-understand-this-deletes-data`); with
 * `NODE_ENV=production` it wants one flag more (`--in-production`). Every case here is a refusal: nothing is undone on this database
 * (what a confirmed Down does is tests/ring1a-migrations.test.ts).
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const cwd = fileURLToPath(new URL("..", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
async function cli(args: string[], extra: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, DATABASE_URL: url, ...extra };
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [tsx, "src/cli.ts", ...args], { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}
const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
/** The last migration applied, and the one under it: from the folder (tests/helpers/migrations.ts), whichever they are. */
const LAST = lastMigration();
const UNDER = migrationBefore(LAST);
const FRIENDS = "083_contact_policy_friends";
const PROPOSAL = "082_proposal_about";
const FILES = "081_message_files";
const M2 = "084_errands_m2";
const INTERFACES = "085_provider_endpoints";
const PERSON = "086_errand_person";
const NOTIF = "088_notification_detail";
const LOOK = "089_agent_looks";
const ZONE = "090_account_timezone";
const NAMES = "080_name_changed_at";
/** The external Agents' seven (100 to 106): asks, 留言, billing, records, hub, disclosures, each run's processor. */
const ASKS = "100_external_run_asks";
const WAITING = "101_external_waiting";
const BILLING = "102_external_billing";
const RECORDS = "103_external_agents";
const HUB = "104_external_hub";
const DISCLOSURES = "105_external_disclosures";
const PROCESSOR = "106_external_run_processor";
const ERRANDS = "079_errands";
const DEFERRED = "078_deferred_calls";
const CALLS = "077_call_refusals";
const LEVELS = "076_others_reasoning";
const ACCESS = "075_agent_social_access";
/** Whether `table` exists in this database. */
const exists = async (table: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${table}`])).rows[0]!.t !== null;
/** The names applied, in the runner's order. */
const appliedNames = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on, id")).rows.map((r) => r.name);
/** Whether agents has 076's column `others_reasoning`. */
const hasLevels = async () => ((await db.query("select 1 from information_schema.columns where table_name = 'agents' and column_name = 'others_reasoning'")).rowCount ?? 0) > 0;

describe("what a Down removes is declared", () => {
  it("for 073 to 084, in words an operator can weigh: 075's names the stops, the reports and the policies, 076's the two thinking levels, 077's the senders' lines, 078's the waiting calls, 079's the errands' tables, 080's the names' dates, 081's the coverage lines, the retry fingerprints and the expiry tombstones, 082's the proposals' 称呼 and 关于你 and the confirmation replies, 083's the default it puts back and the Agents it leaves where they are", () => {
    for (const name of ["073_others_columns_and_social_skeleton", "074_others_step_l", ACCESS, LEVELS, CALLS, DEFERRED, ERRANDS, NAMES, FILES, PROPOSAL, FRIENDS, M2, INTERFACES, PERSON, NOTIF, LOOK, ZONE, ASKS, WAITING, BILLING, RECORDS, HUB, DISCLOSURES, PROCESSOR]) expect(DOWN_REMOVES[name]?.length ?? 0, name).toBeGreaterThan(40);
    expect(DOWN_REMOVES[ACCESS]).toMatch(/停止往来|stop/);
    expect(DOWN_REMOVES[ACCESS]).toMatch(/report/);
    expect(DOWN_REMOVES[ACCESS]).toMatch(/polic/);
    expect(DOWN_REMOVES[LEVELS]).toMatch(/thinking level/);
    expect(DOWN_REMOVES[CALLS]).toMatch(/call_refusals/);
    expect(DOWN_REMOVES[DEFERRED]).toMatch(/deferred_calls/);
    expect(DOWN_REMOVES[ERRANDS]).toMatch(/errand_deliveries/);
    expect(DOWN_REMOVES[ERRANDS]).toMatch(/errand_marks/);
    expect(DOWN_REMOVES[NAMES]).toMatch(/name_changed_at/);
    expect(DOWN_REMOVES[FILES]).toMatch(/attachment_coverage/);
    expect(DOWN_REMOVES[FILES]).toMatch(/client_fingerprint/);
    expect(DOWN_REMOVES[FILES]).toMatch(/attachment_expiries/);
    expect(DOWN_REMOVES[PROPOSAL]).toMatch(/persona_proposals.about/);
    expect(DOWN_REMOVES[PROPOSAL]).toMatch(/agent_runs.confirms/);
    expect(DOWN_REMOVES[FRIENDS]).toMatch(/contact_policy/);
    expect(DOWN_REMOVES[FRIENDS]).toMatch(/stay/);
    expect(DOWN_REMOVES[INTERFACES]).toMatch(/interface/);
    expect(DOWN_REMOVES[PERSON]).toMatch(/REFUSES/);
    expect(DOWN_REMOVES[PERSON]).toMatch(/errand_reply_of/);
    expect(DOWN_REMOVES[M2]).toMatch(/REFUSES/);
    expect(DOWN_REMOVES[M2]).toMatch(/errand_owed/);
    expect(DOWN_REMOVES[M2]).toMatch(/Stop the instance and its workers/);
    expect(DOWN_REMOVES[ASKS]).toMatch(/external_run_asks/);
    expect(DOWN_REMOVES[WAITING]).toMatch(/external_waiting/);
    expect(DOWN_REMOVES[BILLING]).toMatch(/agent_runs.billing/);
    expect(DOWN_REMOVES[RECORDS]).toMatch(/external_agents/);
    expect(DOWN_REMOVES[RECORDS]).toMatch(/agents.producer/);
    expect(DOWN_REMOVES[HUB]).toMatch(/external_mark/);
    expect(DOWN_REMOVES[DISCLOSURES]).toMatch(/external_member_disclosures/);
    expect(DOWN_REMOVES[PROCESSOR]).toMatch(/agent_runs.processor/);
    expect(DOWN_REMOVES["074_others_step_l"]).toMatch(/20/);
    expect(DOWN_REMOVES[NOTIF]).toMatch(/notification_detail/);
    expect(DOWN_REMOVES[LOOK]).toMatch(/pending_blobs/);
    expect(DOWN_REMOVES[ZONE]).toMatch(/time_zone/);
  });

  it("the poll migration names the answers lost before undoing 161", () => {
    expect(migrationBefore("162_group_polls")).toBe("161_message_cards");
    expect(DOWN_REMOVES["162_group_polls"]).toMatch(/card_answers.*must be undone before 161\./);
  });

  it("the made file migration describes the structure and preview lost before undoing 159", () => {
    expect(migrationBefore("160_made_files")).toBe("159_run_reasoning_left_out");
    expect(DOWN_REMOVES["160_made_files"]).toMatch(/attachments\.made and attachments\.preview.*must be undone before 159\./);
  });

  it("a note's 'must be undone before NNN' names the migration right under it in the folder (083's names 082, not the 081 its branch was written over)", () => {
    const said = Object.entries(DOWN_REMOVES).flatMap(([name, text]) => {
      const m = /must be undone before (\d{3})/.exec(text);
      return m ? [[name, m[1]!] as const] : [];
    });
    expect(said.map(([name]) => name)).toEqual(expect.arrayContaining(["076_others_reasoning", FILES, PROPOSAL, FRIENDS]));
    for (const [name, under] of said) expect(migrationBefore(name).slice(0, 3), name).toBe(under);
  });
});

describe("undoMigration refuses by default", () => {
  it("without the confirmation; in production without the second word; for a name that is not the last applied: nothing is undone", async () => {
    expect(await last()).toBe(LAST);
    await expect(undoMigration(url, LAST, { quiet: true })).rejects.toThrow(/--i-understand-this-deletes-data/);
    await expect(undoMigration(url, LAST, { quiet: true, confirmed: true, nodeEnv: "production" })).rejects.toThrow(/--in-production/);
    await expect(undoMigration(url, "074_others_step_l", { quiet: true, confirmed: true })).rejects.toThrow(new RegExp(`last migration applied is ${LAST}`));
    await expect(undoMigration(url, UNDER, { quiet: true, confirmed: true })).rejects.toThrow(new RegExp(`last migration applied is ${LAST}`));
    await expect(undoMigration(url, "074_others_step_l", { quiet: true, confirmed: true, nodeEnv: "production", inProduction: true })).rejects.toThrow(/last migration applied/);
    expect(await last()).toBe(LAST);
    expect([await exists("access_bars"), await exists("call_refusals"), await exists("deferred_calls"), await exists("errands")]).toEqual([true, true, true, true]);
  });
});

describe("the command", () => {
  it("prints what the Down removes and refuses without the flag (exit 1, nothing undone); in production it names the further flag; a name that is not the last is refused before anything", async () => {
    const bare = await cli(["migrate:down", "--name", LAST]);
    expect(bare.code).not.toBe(0);
    expect(bare.stdout).toContain(DOWN_REMOVES[LAST]!);
    expect(bare.stderr).toContain("--i-understand-this-deletes-data");
    expect(bare.stdout).not.toContain("undone:");
    const prod = await cli(["migrate:down", "--name", LAST, "--i-understand-this-deletes-data"], { NODE_ENV: "production", APP_ORIGIN: "https://example.test", AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000" });
    expect(prod.code).not.toBe(0);
    expect(prod.stderr).toContain("--in-production");
    const wrong = await cli(["migrate:down", "--name", "074_others_step_l", "--i-understand-this-deletes-data"]);
    expect(wrong.code).not.toBe(0);
    expect(wrong.stderr).toContain(`the last migration applied is ${LAST}`);
    expect(await last()).toBe(LAST);
  }, 120_000);
});

/**
 * Holds the FIRST `undoMigration` that makes its name check right after that check has answered — between its check and its Down —
 * until `release`. (Its check is the one statement that reads the last migration's name; every other statement passes through.)
 */
async function pausedAfterCheck() {
  const pg = await import("pg");
  const query = pg.default.Client.prototype.query;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let checks = 0;
  const spy = vi.spyOn(pg.default.Client.prototype, "query").mockImplementation(function (this: unknown, ...args: unknown[]) {
    const result = (query as (...a: unknown[]) => unknown).apply(this, args);
    if (typeof args[0] !== "string" || !args[0].startsWith("select name from pgmigrations") || ++checks !== 1) return result;
    return (result as Promise<unknown>).then(async (rows) => (await gate, rows));
  } as never);
  return { release: () => release(), checked: () => checks, restore: () => spy.mockRestore() };
}
const settledWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

describe("two operators at once (fix round 3, point 5)", () => {
  it("both name the last migration and both confirm: exactly one Down runs, the other is refused once its turn comes, and the migration under it is still applied", async () => {
    expect(await last()).toBe(LAST);
    const before = await appliedNames();
    // The interleaving that matters: the first operator has made its check ("080 is the last") and has NOT begun its Down when the
    // second one starts. Without a lock held from the check to the end of the Down, the second one would check, undo 080 and
    // return, and the first would then undo 079 under it (fix round 4: the pause is between the check and the Down, under the lock).
    const pause = await pausedAfterCheck();
    const first = undoMigration(url, LAST, { quiet: true, confirmed: true });
    first.catch(() => {});
    for (let i = 0; i < 200 && pause.checked() === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(pause.checked()).toBe(1);
    const second = undoMigration(url, LAST, { quiet: true, confirmed: true });
    second.catch(() => {});
    // The second one waits for the first one's lock: it neither checks nor undoes anything meanwhile.
    expect(await settledWithin(second, 2000)).toBe(false);
    expect(pause.checked()).toBe(1);
    expect(await last()).toBe(LAST);
    pause.release();
    const both = await Promise.allSettled([first, second]);
    pause.restore();
    try {
      expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect(String((both[1] as PromiseRejectedResult).reason)).toMatch(new RegExp(`last migration applied is ${UNDER}, not ${LAST}`));
      expect(await last()).toBe(UNDER);
      // Exactly one Down ran: the last one's row alone is gone (what each Down drops is its migration's own test: migration-0NN).
      expect(await appliedNames()).toEqual(before.slice(0, -1));
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(LAST);
  }, 120_000);
});

describe("a Down and a deploy's Up at once (fix round 4, F6)", () => {
  it("the Down has checked that 076 is the last and has not begun; a deploy's Up (077 to the last) starts: it is refused, not interleaved — the Down undoes 076, the one it named, never the 077 an Up slipped under it", async () => {
    await undoAfter(url, LEVELS);
    expect(await last()).toBe(LEVELS);
    const pause = await pausedAfterCheck();
    let down: Promise<void> = Promise.resolve();
    try {
      down = undoMigration(url, LEVELS, { quiet: true, confirmed: true });
      down.catch(() => {});
      for (let i = 0; i < 200 && pause.checked() === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(pause.checked()).toBe(1);
      // The deploy: it finds a migration command at work (the runner's own lock, which the Down holds) and applies nothing.
      await expect(runMigrations(url, { quiet: true })).rejects.toThrow(/Another migration is already running/);
      expect(await last()).toBe(LEVELS);
      pause.release();
      await down;
      expect(await last()).toBe(ACCESS);
      expect([await exists("external_run_asks"), await exists("errands"), await exists("deferred_calls"), await exists("call_refusals"), await hasLevels(), await exists("access_bars")]).toEqual([false, false, false, false, false, true]);
    } finally {
      pause.release();
      await down.catch(() => {});
      pause.restore();
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(LAST);
  }, 120_000);
});
