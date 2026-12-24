import { beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapOwner } from "../src/admin/operators.ts";
import { mailModelAlerts, mailSpendAlert } from "../src/admin/alerts.ts";
import { mailPolicy } from "../src/auth/mailer.ts";
import { ModelError, type ModelCall, type ModelGateway } from "../src/models/gateway.ts";
import { SiteRest } from "../src/models/site-rest.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, makePerson, OWNER_EMAIL, setOperatorPassword } from "./helpers/operators.ts";
import { SITE_ENV } from "./helpers/agents.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, SITE_TIMEZONE: "Asia/Tokyo", SITE_MODELS_WARN_USD_PER_DAY: "1" }, agentWorker: false });
const now = new Date("2026-12-18T14:58:00Z");
const midnight = new Date("2026-12-18T15:00:00Z");
const warn = vi.fn();
const policy = () => mailPolicy(app.deps.config, { warn });
const models = (at = now) => mailModelAlerts(db, app.deps.config, policy(), at);
// (On the app's own connections, as its sweep sends it: one test counts the statements there.)
const spend = (at = now) => mailSpendAlert(app.deps.db, app.deps.config, policy(), at);
const alerts = async () => (await db.query<{ notice_key: string; body: string }>("select notice_key, body from mail_outbox where kind = 'site_alert' order by id")).rows;
let ownerId: string;

beforeEach(async () => {
  await clearOperators(db);
  await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "owner-sentinel" });
  await setOperatorPassword(app, db, OWNER_EMAIL);
  ownerId = (await makePerson(db, "handle_sentinel")).id;
  warn.mockClear();
});

async function run(model: string, error: string | null, count: number, at = now, source = "site", status = error ? "failed" : "done") {
  await db.query(
    `insert into agent_runs (purpose, owner_id, status, source, model, charge_to, error, finished_at)
     select 'draft', $1, $2, $3, $4, case when $3 = 'site' then 'balance' end, $5, $6 from generate_series(1, $7::int)`,
    [ownerId, status, source, model, error, at, count],
  );
}

async function spent(points: number, at = now, estimated = false) {
  await db.query(
    `insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, outcome, created_at, estimated)
     values ($1, 'reply', 'site', 'fast', $2, $2, 'done', $3, $4)`,
    [ownerId, points * 1_000_000, at, estimated],
  );
}

it("three failures without a success name the model and the commonest cause once each site day", async () => {
  await run("fast", "provider_rejected", 2);
  await run("fast", "provider_unavailable", 1, new Date(now.getTime() - 901_000));
  await run("fast", "model_refused", 3, now, "provider");
  await run("fast", "rate_limited", 3);
  await run("fast", "insufficient_points", 3);
  await run("fast", "provider_rejected", 3, now, "site", "stopped");
  await run("thinker", "provider_unavailable", 3);
  await run("thinker", null, 1);
  expect(await models()).toBe(0);
  await run("fast", "model_refused", 1);
  expect(await models()).toBe(1);
  expect(await models()).toBe(0);
  expect(await models(midnight)).toBe(1);
  const rows = await alerts();
  expect(rows.map(r => r.notice_key)).toEqual(["model:fast:2026-12-18", "model:fast:2026-12-19"]);
  expect(rows.every(r => ["fast", "15 分钟", "3 条", "不认这个密钥", "模型与功能"].every(word => r.body.includes(word)))).toBe(true);
  expect(await models(new Date(now.getTime() + 86_400_000))).toBe(0);
});

it("content refused is one person's matter; three people in three places with no answer in between is the vendor's", async () => {
  const people = [ownerId, (await makePerson(db, "second_person")).id, (await makePerson(db, "third_person")).id];
  const agent = (await db.query("insert into principals (kind, handle, display_name, owner_id) values ('agent', 'refused_bot', 'A', $1) returning id", [ownerId])).rows[0].id;
  await db.query("insert into agents (principal_id, model_source, site_model_id) values ($1, 'site', 'fast')", [agent]);
  const group = async () => (await db.query("insert into conversations (type, creator_id, title) values ('group', $1, 'G') returning id", [ownerId])).rows[0].id as string;
  let seq = 0;
  /** A call of `person`'s to that Agent (whoever owns it) that ended so. */
  const reply = (person: string, place: string, error: string | null, model = "fast") =>
    db.query(
      `insert into agent_runs (purpose, owner_id, caller_id, lane, agent_id, conversation_id, status, source, model, charge_to, error, covers_seq, finished_at)
       values ('reply', $1, nullif($2::uuid, $1), case when $2::uuid = $1 then 'own' else 'others' end, $3, $4, $5, 'site', $6, 'balance', $7, $8, $9)`,
      [ownerId, person, agent, place, error ? "failed" : "done", model, error, ++seq, now],
    );
  // One person who tries again and again; and one line in a group that has everyone's calls there refused.
  await run("fast", "content_refused", 5);
  const same = await group();
  for (const person of people) await reply(person, same, "content_refused", "thinker");
  expect(await models()).toBe(0);
  await reply(people[1]!, await group(), "answer_refused");
  expect(await models()).toBe(0);
  await reply(people[2]!, await group(), "content_refused");
  expect(await models()).toBe(1);
  const rows = await alerts();
  expect(rows.map((r) => r.notice_key)).toEqual(["model:fast:2026-12-18"]);
  expect(["fast", "15 分钟", "7 条", "3 个人", "对方"].every((word) => rows[0]!.body.includes(word))).toBe(true);
  // One answer in between: the vendor takes what others send.
  await db.query("delete from mail_outbox where kind = 'site_alert'");
  await reply(people[0]!, await group(), null);
  expect(await models()).toBe(0);
});

it("address and model failures count, while a done run on another model cannot hide them", async () => {
  await run("fast", null, 1);
  await run("thinker", "address_not_allowed", 1);
  await run("thinker", "thinking_exhausted", 1);
  await run("thinker", "provider_unavailable", 1);
  expect(await models()).toBe(1);
});

it("a reply that never reached a model (no key) is not counted for any model", async () => {
  const agent = (await db.query("insert into principals (kind, handle, display_name, owner_id) values ('agent', 'alert_bot', 'A', $1) returning id", [ownerId])).rows[0].id;
  const group = (await db.query("insert into conversations (type, creator_id, title) values ('group', $1, 'G') returning id", [ownerId])).rows[0].id;
  await db.query("insert into agents (principal_id, model_source, site_model_id) values ($1, 'site', 'fast')", [agent]);
  await db.query(
    `insert into agent_runs (purpose, owner_id, agent_id, conversation_id, status, error, covers_seq, finished_at)
     select 'reply', $1, $2, $3, 'failed', 'model_gone', n, $4 from generate_series(1, 3) n`,
    [ownerId, agent, group, now],
  );
  expect(await models()).toBe(0);
  expect(await alerts()).toEqual([]);
});

it("a failed reply whose automatic retry was answered, or is still on its way, failed nobody", async () => {
  await run("fast", "provider_unavailable", 3);
  const failed = (await db.query<{ id: string }>("select id from agent_runs where model = 'fast' order by id")).rows.map(r => r.id);
  const retry = (of: string, status: string, model: string) =>
    db.query(
      `insert into agent_runs (purpose, owner_id, status, source, model, charge_to, error, finished_at, retry_of, auto_attempt)
       values ('draft', $1, $2, 'site', $3, 'balance', $4, $5, $6, 1)`,
      [ownerId, status, model, status === "failed" ? "provider_unavailable" : null, status === "queued" ? null : now, of],
    );
  // One answered by the stand-in, one still queued: only one failure is left standing.
  await retry(failed[0]!, "done", "thinker");
  await retry(failed[1]!, "queued", "fast");
  expect(await models()).toBe(0);
  // The queued one fails too, and a third retry fails: now three replies really failed on the model (two originals and their failed retries count as failures of it).
  await db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = $1 where status = 'queued'", [now]);
  expect(await models()).toBe(1);
  expect((await alerts()).map(r => r.notice_key)).toEqual(["model:fast:2026-12-18"]);
});

describe("a vendor that refuses every call", () => {
  /** The vendor of the site's two models (one key): what it answers, and the sweep that reads what the calls were told. */
  function vendor() {
    let at = now.getTime();
    let says: "provider_unpaid" | "provider_rejected" | null = "provider_unpaid";
    let status: number | undefined;
    const siteRest = new SiteRest(app.deps.config, () => at);
    const gateway = siteRest.watch({
      listModels: () => Promise.reject(new Error("not asked")),
      async *stream() {
        if (says) throw new ModelError(says, status ?? (says === "provider_unpaid" ? 402 : 401));
        yield { type: "finish" };
      },
    } as unknown as ModelGateway);
    return {
      says: (what: typeof says, by?: number) => [says, status] = [what, by],
      /** One call `minutes` later, on a site model or, without one, with a person's own key. */
      async ask(minutes: number, model?: string) {
        at += minutes * 60_000;
        const m = app.deps.config.siteModels.find((x) => x.id === (model ?? "fast"))!;
        const call = { upstreamId: model && `site:${model}`, protocol: m.protocol, baseUrl: m.baseUrl, model: m.model, apiKey: "not-a-real-key", signal: new AbortController().signal };
        try {
          for await (const _ of gateway.stream(call as ModelCall)) void _;
        } catch (e) {
          expect(e).toBeInstanceOf(ModelError);
        }
      },
      sweep: () => mailModelAlerts(db, { ...app.deps.config, siteRest }, policy(), new Date(at)),
    };
  }

  it("is told once for all its models though a stand-in answered every reply, and again only after it was well", async () => {
    const { says, ask, sweep } = vendor();
    await ask(0, "fast");
    await ask(10, "thinker");
    expect(await sweep()).toBe(0);
    await ask(10, "fast");
    expect(await sweep()).toBe(1);
    // It lasts into the third day: the same outage, no second mail.
    for (const later of [1, 1440, 1440]) {
      await ask(later, "fast");
      expect(await sweep()).toBe(0);
    }
    const [mail] = await alerts();
    expect(["api.example.test", "3 次", "余额不足", "fast、thinker"].every((word) => mail!.body.includes(word))).toBe(true);
    expect(mail!.body).not.toContain("not-a-real-key");
    says(null);
    await ask(1, "thinker");
    says("provider_rejected");
    for (const later of [1, 10, 10]) await ask(later, "fast");
    expect(await sweep()).toBe(1);
    expect((await alerts()).map((r) => r.notice_key.split(":").slice(0, 3).join(":"))).toEqual(Array(2).fill("vendor:chat_models:UPSTREAM_TEST_KEY"));
  });

  it("is told of again when it was well in between, on the same day too", async () => {
    const { says, ask, sweep } = vendor();
    for (const outage of [1, 2]) {
      says("provider_unpaid");
      for (const later of [120, 10, 10]) await ask(later, "fast");
      expect([outage, await sweep(), await sweep()]).toEqual([outage, 1, 0]);
      says(null);
      await ask(10, "fast");
    }
    expect(await alerts()).toHaveLength(2);
  });

  it("a 403, which may be about one request's words or place, says nothing of the key: the model whose replies fail so is told of alone", async () => {
    const { says, ask, sweep } = vendor();
    says("provider_rejected", 403);
    for (const later of [0, 10, 10]) await ask(later, "fast");
    expect(await sweep()).toBe(0);
    await run("fast", "provider_rejected", 3, new Date(now.getTime() + 20 * 60_000));
    expect(await sweep()).toBe(1);
    expect((await alerts()).map((r) => r.notice_key)).toEqual(["model:fast:2026-12-19"]);
  });

  it("is one mail, not one for each of its models, when their replies fail", async () => {
    const { says, ask, sweep } = vendor();
    says("provider_rejected");
    for (const model of ["fast", "thinker"]) {
      await run(model, "provider_rejected", 3);
      for (let i = 0; i < 3; i++) await ask(0, model);
    }
    expect(await sweep()).toBe(1);
    const rows = await alerts();
    expect(rows.map((r) => r.notice_key)).toEqual([`vendor:chat_models:UPSTREAM_TEST_KEY:${now.toISOString()}`]);
    expect(["6 次", "不认这个密钥"].every((word) => rows[0]!.body.includes(word))).toBe(true);
  });

  it("one that answers on another model refuses that one model; a person's own key that is refused is that person's matter", async () => {
    const { says, ask, sweep } = vendor();
    for (const later of [0, 10, 10]) await ask(later);
    expect(await sweep()).toBe(0);
    await run("fast", "provider_rejected", 3, new Date(now.getTime() + 20 * 60_000));
    for (let i = 0; i < 3; i++) await ask(0, "fast");
    says(null);
    await ask(0, "thinker");
    expect(await sweep()).toBe(1);
    expect((await alerts()).map((r) => r.notice_key)).toEqual(["model:fast:2026-12-19"]);
  });
});

it("the first sweep after site midnight catches a last-minute crossing under the closed day's key", async () => {
  await spent(800);
  expect(await spend()).toBe(1);
  await spent(200, new Date(midnight.getTime() - 1000), true);
  await spent(800, midnight);
  const after = new Date(midnight.getTime() + 30_000);
  const query = vi.spyOn(app.deps.db, "query");
  try {
    expect(await spend(after)).toBe(2);
    expect(query.mock.calls.filter(([sql]) => String(sql).includes("sum(micro)")).length).toBe(1);
  } finally {
    query.mockRestore();
  }
  expect(await spend(after)).toBe(0);
  const rows = await alerts();
  expect(rows.map(r => r.notice_key).sort()).toEqual(["spend:2026-12-18:100", "spend:2026-12-18:80", "spend:2026-12-19:80"]);
  const closed = rows.find(r => r.notice_key === "spend:2026-12-18:100")!;
  expect(["2026-12-18", "100%", "花了约"].every(word => closed.body.includes(word)) && !closed.body.includes("今天")).toBe(true);
  expect(await spend(new Date(midnight.getTime() + 86_400_000 * 2))).toBe(0);
});

it("a failed insert for the closed day is retried without another crossing", async () => {
  await spent(1000, new Date(midnight.getTime() - 1000));
  const reader = { query: db.query.bind(db) };
  const sweep = () => mailSpendAlert(reader, app.deps.config, policy(), midnight);
  await db.query("alter table mail_outbox add constraint reject_spend check (notice_key not like 'spend:%')");
  try {
    await expect(sweep()).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.query("alter table mail_outbox drop constraint reject_spend");
  }
  expect(await sweep()).toBe(1);
  expect(await sweep()).toBe(0);
  expect((await alerts()).map(r => r.notice_key)).toEqual(["spend:2026-12-18:100"]);
});

it("spending warns first at 80 then at 100, with an estimate only when the reader reports one", async () => {
  await spent(799);
  expect(await spend()).toBe(0);
  await spent(1);
  expect(await spend()).toBe(1);
  expect(await spend()).toBe(0);
  await spent(230, now, true);
  expect(await spend()).toBe(1);
  expect(await spend()).toBe(0);
  const rows = await alerts();
  expect(rows.map(r => r.notice_key)).toEqual(["spend:2026-12-18:80", "spend:2026-12-18:100"]);
  expect(rows[0]!.body.includes("约")).toBe(false);
  expect(rows[0]!.body.includes("80%")).toBe(true);
  expect(["100%", "1 美元", "约 1.03 美元", "不会因此拒绝任何人"].every(word => rows[1]!.body.includes(word))).toBe(true);
});

it("what the site paid for searches, pictures and judgements counts towards the line, and the mail says where the money went", async () => {
  await spent(500);
  await db.query("insert into web_search_days (scope, day, searches, spent_micro_usd) values ('site', '2026-12-18', 30, 210000)");
  expect(await spend()).toBe(0);
  await db.query("insert into image_days (day, dispatched, spent_micro_usd) values ('2026-12-18', 6, 90000)");
  expect(await spend()).toBe(1);
  const [mail] = await alerts();
  expect(mail!.notice_key).toBe("spend:2026-12-18:80");
  expect(mail!.body).toContain("今天到目前为止花了约 0.8 美元：聊天和记忆 0.5，联网搜索 0.21，画图约 0.09。");
  expect(mail!.body).not.toContain("判断");
});

it("crossing both lines at once writes just the higher one, and an unset amount reads nothing", async () => {
  await spent(1000);
  expect(await spend()).toBe(1);
  expect(await spend()).toBe(0);
  const both = await alerts();
  expect(both.map(r => r.notice_key)).toEqual(["spend:2026-12-18:100"]);
  expect([both[0]!.body.includes("100%"), both[0]!.body.includes("80%")]).toEqual([true, false]);
  const query = vi.fn(() => { throw new Error("unexpected read"); });
  expect(await mailSpendAlert({ query }, { ...app.deps.config, siteModelsWarnUsdPerDay: null }, policy(), now)).toBe(0);
  expect(query).not.toHaveBeenCalled();
});

it("a site without an active owner logs once a site day and retries when an owner returns", async () => {
  await db.query("update operators set disabled_at = now()");
  await run("fast", "provider_rejected", 3);
  await spent(1000);
  expect(await models()).toBe(0);
  expect(await spend()).toBe(0);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await models(midnight)).toBe(0);
  expect(warn).toHaveBeenCalledTimes(2);
  await db.query("update operators set disabled_at = null");
  expect(await models(midnight)).toBe(1);
});

it("a failed model mail does not stop the minute sweep, suppress spending or prevent a retry", async () => {
  // As in the reply worker, the database dates the run. The application clock can be ahead of it.
  const at = (await db.query<{ at: Date }>("select now() as at")).rows[0]!.at;
  await run("fast", "provider_rejected", 3, at);
  await spent(1000, new Date());
  await db.query("alter table mail_outbox add constraint fail_model check (notice_key not like 'model:%')");
  const warning = vi.spyOn(app.log, "warn");
  try {
    await app.staleRunSweep.run();
    expect(warning).toHaveBeenCalledWith({ metric: "model_alert_failed" }, expect.any(String));
    expect((await alerts()).map(r => r.notice_key.split(":")[0])).toEqual(["spend"]);
  } finally {
    warning.mockRestore();
    await db.query("alter table mail_outbox drop constraint fail_model");
  }
  await app.staleRunSweep.run();
  expect((await alerts()).map(r => r.notice_key.split(":")[0])).toEqual(["spend", "model"]);
});
