import { afterEach, expect, it } from "vitest";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, seatPerson, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { inOneMoment } from "./helpers/markers.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";
import { statements } from "./helpers/statements.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * What the site asks of its ten database connections for the things people do most (docs/status/2026-12-23-load.md): a page that comes
 * back, a message sent, a chat read. The numbers are what they are today, not limits: one that goes up is a reason to look at what was added.
 * Before 2026-12-24 a sync was 20 and ten markers of one person in one chat were ten writes.
 */
const { app } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), models: scriptedGateway(), agentWorker: false });
afterEach(closeAllSockets);

/** The statements of `fn` and of what the hub delivers because of it. */
const counted = async (fn: () => Promise<unknown>) => {
  await app.realtime.idle();
  return statements(async () => {
    await fn();
    await app.realtime.idle();
  });
};

let txn = 0;
const say = (who: Actor, conv: string, text: string, extra: object = {}) =>
  api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `count-${++txn}`, ...extra });

it("a sync, a message in a chat of two and in a group of twenty, and a read marker ask this many statements", async () => {
  const [me, bob, cid] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cid")];
  const agent = (await mustCreateAgent(app, me, { handle: "helper", name: "Helper" })) as { id: string; conversationId: string };
  const { conversationId: dm } = await befriend(app, me, bob);
  const team = await group(app, me, "team", [bob, cid]);
  await seedSocial(app, { owner: me, agentId: agent.id, visitor: bob });
  for (let i = 0; i < 3; i++) {
    await say(bob, dm, `hello ${i}`);
    await say(cid, team, `there ${i}`);
  }
  await say(me, agent.conversationId, "hi");
  await say(me, team, "a quote", { replyToSeq: 2 });
  const sync = () => app.inject({ method: "GET", url: "/api/sync", headers: { cookie: me.cookie, "x-time-zone": "Asia/Tokyo" } });
  expect((await sync()).statusCode).toBe(200); // The first one keeps the browser's zone.
  const syncs = await counted(sync);

  await connect(app, me);
  await connect(app, bob);
  const inTwo = await counted(() => say(bob, dm, "now"));
  const big = await group(app, me, "big", [bob, cid]);
  for (let i = 0; i < 17; i++) await seatPerson(app, big, `P${i}`, 0);
  const inTwenty = await counted(() => say(bob, big, "now"));

  const reads = await counted(() => inOneMoment(4, () => Promise.all([1, 2, 3, 4].map((seq) => api(app, me, "POST", `/api/conversations/${team}/read`, { seq })))));
  const writes = reads.filter((text) => text.includes("update memberships ms set read_seq"));

  expect({ sync: syncs.length, inTwo: inTwo.length, inTwenty: inTwenty.length, writesOfFourMarkers: writes.length }).toEqual({
    sync: 12,
    inTwo: 15,
    inTwenty: 13,
    writesOfFourMarkers: 1,
  });
});
