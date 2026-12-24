import http from "node:http";
import type net from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mailJudgeAlert } from "../src/admin/alerts.ts";
import { bootstrapOwner } from "../src/admin/operators.ts";
import { mailPolicy } from "../src/auth/mailer.ts";
import { createJudge, JudgeError } from "../src/judge/client.ts";
import { JudgeWatch } from "../src/judge/watch.ts";
import { DOWN_AFTER_FAILURES, DOWN_AFTER_MS, KNOWN_FOR_MS } from "../src/streaks.ts";
import { ADMIN_ENV, clearOperators, OWNER_EMAIL, setOperatorPassword } from "./helpers/operators.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * On 2026-12-23 the judgement vendor's account ran out of money: every question was answered 402, group talk and memory's sorting stopped,
 * and nothing told anybody. Now the client tells a watch how each call to a channel ended, and the sweep mails the operators.
 */
const T0 = Date.parse("2026-12-18T10:00:00Z");

describe("the watch", () => {
  it("takes a channel as down after three failures in a row over fifteen minutes, and an answer clears it", () => {
    const watch = new JudgeWatch();
    for (let i = 0; i < DOWN_AFTER_FAILURES; i++) watch.saw(0, i === 0 ? "timeout" : "unpaid", T0 + i);
    watch.saw(0, "unpaid", T0 + DOWN_AFTER_MS - 1);
    expect(watch.down(T0 + DOWN_AFTER_MS)).toEqual([]);
    watch.saw(0, "unpaid", T0 + DOWN_AFTER_MS);
    expect(watch.down(T0 + DOWN_AFTER_MS)).toEqual([{ channel: 0, reason: "unpaid" }]);
    expect(watch.someLeft(2, T0 + DOWN_AFTER_MS)).toBe(true);
    expect(watch.someLeft(1, T0 + DOWN_AFTER_MS)).toBe(false);
    watch.saw(0, null, T0 + DOWN_AFTER_MS);
    expect(watch.down(T0 + 10 * DOWN_AFTER_MS)).toEqual([]);
  });

  it("a backup that failed for a moment and is asked no more, as the first channel answers again, is not down", () => {
    const watch = new JudgeWatch();
    for (let i = 0; i < 3; i++) for (const channel of [0, 1]) watch.saw(channel, "network", T0 + i * 1000);
    for (let at = T0 + 60_000; at < T0 + 48 * 3_600_000; at += 60_000) watch.saw(0, null, at);
    for (const later of [DOWN_AFTER_MS, 24 * 3_600_000, 48 * 3_600_000]) expect(watch.down(T0 + later)).toEqual([]);
  });

  it("one that was down is not said to be so for days on what it did then", () => {
    const watch = new JudgeWatch();
    for (const at of [0, 1, DOWN_AFTER_MS]) watch.saw(1, "network", T0 + at);
    expect(watch.down(T0 + DOWN_AFTER_MS)).toEqual([{ channel: 1, reason: "network" }]);
    expect(watch.down(T0 + DOWN_AFTER_MS + KNOWN_FOR_MS)).toEqual([]);
  });

  it("two failures are not enough however far apart, and a call with no place says nothing", () => {
    const watch = new JudgeWatch();
    watch.saw(0, "network", T0);
    watch.saw(0, "network", T0 + DOWN_AFTER_MS);
    for (let i = 0; i < 9; i++) watch.saw(0, "busy", T0 + DOWN_AFTER_MS);
    expect(watch.down(T0 + DOWN_AFTER_MS)).toEqual([]);
  });

  it("a channel without a key is not down, but is not left to answer either", () => {
    const watch = new JudgeWatch();
    for (let i = 0; i < 5; i++) {
      watch.saw(0, "unpaid", T0 + (i * DOWN_AFTER_MS) / 4);
      watch.saw(1, "key_unset", T0);
    }
    expect(watch.down(T0 + DOWN_AFTER_MS)).toEqual([{ channel: 0, reason: "unpaid" }]);
    expect(watch.someLeft(2, T0 + DOWN_AFTER_MS)).toBe(false);
  });
});

describe("the client tells it", () => {
  it("402 is `unpaid`, on the channel that answered it; the next channel's answer is its own", async () => {
    const servers = await Promise.all(
      [402, 200].map(
        (status) =>
          new Promise<http.Server>((ready) => {
            const server = http.createServer((req, res) => {
              req.resume();
              req.on("end", () => res.writeHead(status, { "content-type": "application/json" }).end(status === 200 ? '{"answers":{"q":{"noul":0.9}}}' : "{}"));
            });
            server.listen(0, "127.0.0.1", () => ready(server));
          }),
      ),
    );
    try {
      const channels = servers.map((s) => ({ url: `http://127.0.0.1:${(s.address() as net.AddressInfo).port}/v1`, apiKeyEnv: "A_KEY" }));
      const saw = vi.fn();
      const question = [{ key: "q", type: "noul" as const, instructions: "Is it?" }];
      const make = (some: typeof channels) => createJudge({ model: "m", channels: some, timeoutMs: 2000 } as never, { allowInsecureLocal: true, env: { A_KEY: "k" }, watch: { saw } });
      expect((await make(channels).ask("x", question)).get("q")).toEqual({ type: "noul", p: 0.9 });
      expect(saw.mock.calls).toEqual([[0, "unpaid"], [1, null]]);
      const alone = await make([channels[0]!]).ask("x", question).catch((e: unknown) => e);
      expect(alone).toBeInstanceOf(JudgeError);
      expect((alone as JudgeError).reason).toBe("unpaid");
    } finally {
      for (const s of servers) s.close();
    }
  });

  /** A judge of one channel that answers as `answer` does, with what the watch was told. */
  async function alone(answer: (res: http.ServerResponse) => void, timeoutMs: number, run: (ask: (signal?: AbortSignal) => Promise<unknown>, saw: ReturnType<typeof vi.fn>) => Promise<void>) {
    const server = http.createServer((req, res) => void req.resume().on("end", () => answer(res)));
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const saw = vi.fn();
    const channels = [{ url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`, apiKeyEnv: "A_KEY" }];
    const judge = createJudge({ model: "m", channels, timeoutMs } as never, { allowInsecureLocal: true, env: { A_KEY: "k" }, watch: { saw } });
    try {
      await run((signal) => judge.ask("x", [{ key: "q", type: "noul", instructions: "Is it?" }], signal).catch((e: unknown) => e), saw);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("a channel that says nothing at all is told as a timeout, though the caller's own time ends with it; one the caller left early is not", async () => {
    await alone(() => {}, 200, async (ask, saw) => {
      // As every caller bounds its call: its channels' time together, begun before the channel is asked.
      for (let i = 0; i < 3; i++) await ask(AbortSignal.timeout(200));
      expect(saw.mock.calls).toEqual([[0, "timeout"], [0, "timeout"], [0, "timeout"]]);
      await ask(AbortSignal.timeout(20));
      expect(saw).toHaveBeenCalledTimes(3);
    });
  });

  it("an answer to none of the questions is no answer", async () => {
    await alone((res) => void res.writeHead(200, { "content-type": "application/json" }).end('{"answers":{}}'), 2000, async (ask, saw) => {
      expect(await ask()).toMatchObject({ reason: "shape" });
      expect(saw.mock.calls).toEqual([[0, "shape"]]);
    });
  });
});

describe("the operators' mail", () => {
  const JUDGE = { model: "m", channels: [{ url: "https://one.example.test/v1", apiKeyEnv: "J1_KEY" }, { url: "https://two.example.test/v1", apiKeyEnv: "J2_KEY" }] };
  const { app, db } = useApp({ env: { ...ADMIN_ENV, JUDGE: JSON.stringify(JUDGE), J1_KEY: "k1", J2_KEY: "k2", SITE_TIMEZONE: "Asia/Tokyo" }, agentWorker: false });
  const mails = async () => (await db.query<{ notice_key: string; subject: string; body: string }>("select notice_key, subject, body from mail_outbox where kind = 'site_alert' order by id")).rows;

  beforeEach(async () => {
    await clearOperators(db);
    await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "owner" });
    await setOperatorPassword(app, db, OWNER_EMAIL);
  });

  it("is written once a day for a channel that stopped, and once more when none is left", async () => {
    const watch = new JudgeWatch();
    const at = new Date(T0 + DOWN_AFTER_MS);
    const send = (now = at) => mailJudgeAlert(db, app.deps.config, watch, mailPolicy(app.deps.config, { warn: vi.fn() }), now);
    expect(await send()).toBe(0);
    const failing = (channel: number, reason: "unpaid" | "timeout", from: number) => [0, 1, DOWN_AFTER_MS].forEach((ms) => watch.saw(channel, reason, from + ms));
    failing(0, "unpaid", T0);
    expect(await send()).toBe(1);
    expect(await send()).toBe(0);
    failing(1, "timeout", T0);
    expect(await send()).toBe(1);
    for (const channel of [0, 1]) watch.saw(channel, channel === 0 ? "unpaid" : "timeout", at.getTime() + 86_400_000);
    expect(await send(new Date(at.getTime() + 86_400_000))).toBe(1);
    const rows = await mails();
    expect(rows.map((r) => r.notice_key)).toEqual(["judge:some:2026-12-18", "judge:none:2026-12-18", "judge:none:2026-12-19"]);
    expect(rows[0]!.body).toContain("one.example.test");
    expect(rows[0]!.body).toContain("余额不足");
    expect(rows[0]!.body).not.toContain("two.example.test");
    expect(rows[1]!.body).toContain("two.example.test");
    expect(rows[1]!.body).toContain("没有一条线路能回答");
  });
});
