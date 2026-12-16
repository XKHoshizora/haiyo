import { describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { othersReachedNotice } from "../src/agents/runs.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * The owner's notice that others' use of their Agents reached their one number (agents/runs.ts `othersReachedNotice`) belongs to the
 * site day of the refusal that called for it: a notice delivered once that day is over says nothing (replies for others work again), and
 * never takes the place of the next day's own notice. Once a site day per owner, as before, with that day's number and its end.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai" }, agentWorker: false });

const notices = async (ownerId: string) =>
  (
    await db.query<{ points: string; resets: string }>(
      `select m.body ->> 'points' as points, m.body ->> 'resetsAt' as resets from messages m join agent_conversations ac on ac.conversation_id = m.conversation_id
        where ac.owner_id = $1 and m.kind = 'system' and m.body ->> 'event' = 'others_limit_reached' order by m.seq`,
      [ownerId],
    )
  ).rows;

describe("the owner's notice that others' use reached their number", () => {
  it("carries the day of its refusal: delivered after that day it says nothing and leaves today's notice to be said; once a day, with that day's number", async () => {
    const owner = await signUp(app, "notice_day");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const now = new Date();
    const lastNight = new Date(now.getTime() - 86_400_000);
    expect(siteDay(lastNight, app.deps.config.siteTimezone)).not.toBe(siteDay(now, app.deps.config.siteTimezone));
    // Refused yesterday (its number 300 then), delivered now: yesterday is over — nothing appended.
    expect(await db.tx((t) => othersReachedNotice(t, app.deps.config, { ownerId: owner.id, agentId: agent.id, pointsMicro: 300_000_000n, at: lastNight }, now))).toBeNull();
    expect(await notices(owner.id)).toEqual([]);
    // Today's refusal (its number 150 today): told, with today's end.
    expect(await db.tx((t) => othersReachedNotice(t, app.deps.config, { ownerId: owner.id, agentId: agent.id, pointsMicro: 150_000_000n, at: now }, now))).not.toBeNull();
    const told = await notices(owner.id);
    expect(told).toHaveLength(1);
    expect(told[0]!.points).toBe("150");
    expect(siteDay(new Date(new Date(told[0]!.resets).getTime() - 1000), app.deps.config.siteTimezone)).toBe(siteDay(now, app.deps.config.siteTimezone));
    // Once a day.
    expect(await db.tx((t) => othersReachedNotice(t, app.deps.config, { ownerId: owner.id, agentId: agent.id, pointsMicro: 150_000_000n, at: now }, now))).toBeNull();
    expect(await notices(owner.id)).toHaveLength(1);
  });
});
