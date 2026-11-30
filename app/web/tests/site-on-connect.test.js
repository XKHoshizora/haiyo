// Several attachments in one message, step 0 (design 2026-12-01 §3, W7): a signed-in tab reads `/api/site` on every connection of the
// sync layer — the first and each reconnect, as a service restart (the switch-on) closes every socket — and keeps how many files one
// message may carry in `model.site`. Until it has an answer it assumes 1; an answer it cannot read is 1.
import { afterEach, describe, expect, it, vi } from "vitest";
import { initial } from "../src/data/model.js";
import { attachmentsPerMessage, httpTransport, start } from "../src/data/sync.js";
import * as routes from "../src/api/routes.js";
import { deferred, fakeTimers, fakeTransport, settle } from "./fixtures.js";

let engines = [];
afterEach(() => {
  for (const e of engines) e.stop();
  engines = [];
  vi.restoreAllMocks();
});

/** The fake transport with `/api/site` answering `answers` in turn (the last one again after that). */
function withSite(answers) {
  const t = fakeTransport();
  let i = 0;
  t.getSite = vi.fn(() => {
    t.log.push("site");
    const answer = answers[Math.min(i++, answers.length - 1)];
    return typeof answer === "function" ? answer() : Promise.resolve(answer);
  });
  return t;
}

function run(transport) {
  const box = { model: initial() };
  const timers = fakeTimers();
  const engine = start(transport, { getModel: () => box.model, setModel: (m) => (box.model = m), timers, now: timers.now, random: () => 0.5 });
  engines.push(engine);
  return { box, timers, engine };
}

describe("/api/site on each connection", () => {
  it("is asked on the first connection, and what it says is kept", async () => {
    const t = withSite([{ mailDelivered: true, termsRequired: true, attachmentsPerMessage: 10 }]);
    const { box } = run(t);
    expect(attachmentsPerMessage(box.model)).toBe(1);
    await settle();
    expect(t.getSite).toHaveBeenCalledTimes(1);
    expect(box.model.site).toEqual({ attachmentsPerMessage: 10 });
    expect(attachmentsPerMessage(box.model)).toBe(10);
  });

  it("is asked again on every reconnect: a service restarted with the switch off (or rolled back) says 1 again", async () => {
    const t = withSite([{ attachmentsPerMessage: 10 }, { attachmentsPerMessage: 1 }]);
    const { box, timers } = run(t);
    await settle();
    expect(attachmentsPerMessage(box.model)).toBe(10);
    t.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(2);
    expect(t.getSite).toHaveBeenCalledTimes(2);
    expect(attachmentsPerMessage(box.model)).toBe(1);
  });

  it("an answer without the field (a service before albums), or with one it cannot read, is 1", async () => {
    for (const answer of [{ mailDelivered: true, termsRequired: true }, { attachmentsPerMessage: 0 }, { attachmentsPerMessage: 11 }, { attachmentsPerMessage: "10" }, { attachmentsPerMessage: 2.5 }, null]) {
      const t = withSite([{ attachmentsPerMessage: 10 }, answer]);
      const { box, timers } = run(t);
      await settle();
      t.socket.drop(1006);
      timers.advance(60_000);
      await settle();
      expect(attachmentsPerMessage(box.model), JSON.stringify(answer)).toBe(1);
    }
  });

  it("a failed ask leaves the connection as it is and changes nothing held; the next connection asks again", async () => {
    const t = withSite([() => Promise.reject(Object.assign(new Error("down"), { status: 503 })), { attachmentsPerMessage: 10 }]);
    const { box, timers } = run(t);
    await settle();
    expect(t.log).toContain("social");
    expect(attachmentsPerMessage(box.model)).toBe(1);
    t.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(attachmentsPerMessage(box.model)).toBe(10);
  });

  it("an answer that comes after its connection was replaced is not applied", async () => {
    const late = deferred();
    const t = withSite([() => late.promise, { attachmentsPerMessage: 1 }]);
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    late.resolve({ attachmentsPerMessage: 10 });
    await settle();
    expect(attachmentsPerMessage(box.model)).toBe(1);
  });

  it("the real transport asks GET /api/site (the route the signed-out pages read)", () => {
    expect(httpTransport().getSite).toBe(routes.getSite);
  });
});
