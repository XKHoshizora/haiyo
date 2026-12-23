// Several attachments in one message, step 0 (design 2026-12-01 §3, W7): a signed-in tab reads `/api/site` on every connection of the
// sync layer — the first and each reconnect, as a service restart (the switch-on) closes every socket — and keeps how many files one
// message may carry in `model.site`. Until it has an answer it assumes 1; an answer it cannot read is 1.
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySocial, initial } from "../src/data/model.js";
import { attachmentsPerMessage, httpTransport, start } from "../src/data/sync.js";
import { toView } from "../src/data/viewmodel.js";
import * as routes from "../src/api/routes.js";
import { ANN, D1, deferred, direct, emptySocial, fakeTimers, fakeTransport, settle, syncOf, wire } from "./fixtures.js";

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

  it("an answer without the field (a service before albums), or with any value but 10, is 1", async () => {
    const others = [2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ attachmentsPerMessage: n }));
    for (const answer of [{ mailDelivered: true, termsRequired: true }, { attachmentsPerMessage: 0 }, { attachmentsPerMessage: 11 }, { attachmentsPerMessage: "10" }, { attachmentsPerMessage: 2.5 }, null, ...others]) {
      const t = withSite([{ attachmentsPerMessage: 10 }, answer]);
      const { box, timers } = run(t);
      await settle();
      t.socket.drop(1006);
      timers.advance(60_000);
      await settle();
      expect(attachmentsPerMessage(box.model), JSON.stringify(answer)).toBe(1);
    }
  });

  // (After a rollback the service says 1, or nothing: a 10 held from the connection before must never outlive that connection.)
  describe("a 10 held from the connection before is gone as soon as the next one starts", () => {
    const reconnectAfterTen = async (next) => {
      const t = withSite([{ attachmentsPerMessage: 10 }, next]);
      const { box, timers } = run(t);
      await settle();
      expect(attachmentsPerMessage(box.model)).toBe(10);
      t.socket.drop(1006);
      timers.advance(60_000);
      await settle();
      expect(t.log.filter((x) => x === "connect")).toHaveLength(2);
      return box;
    };

    it("while the new connection's ask is still pending", async () => {
      const box = await reconnectAfterTen(() => deferred().promise);
      expect(attachmentsPerMessage(box.model)).toBe(1);
    });

    it("when the new connection's ask fails", async () => {
      const box = await reconnectAfterTen(() => Promise.reject(Object.assign(new Error("down"), { status: 503 })));
      expect(attachmentsPerMessage(box.model)).toBe(1);
    });

    it("when the new connection's answer is 2", async () => {
      const box = await reconnectAfterTen({ attachmentsPerMessage: 2 });
      expect(attachmentsPerMessage(box.model)).toBe(1);
    });

    it("already before the new socket opens", async () => {
      const t = withSite([{ attachmentsPerMessage: 10 }]);
      const { box, timers } = run(t);
      await settle();
      t.autoOpen = false;
      t.socket.drop(1006);
      timers.advance(60_000);
      await settle();
      expect(attachmentsPerMessage(box.model)).toBe(1);
    });
  });

  it("across a reconnect that turns albums on, today's texts and files (first sync, then the next) are read and drawn as before", async () => {
    const t = withSite([{ attachmentsPerMessage: 1 }, { attachmentsPerMessage: 10 }]);
    const pdf = { id: "00000000-0000-4000-8000-00000000f001", name: "报告.pdf", size: 4096, inline: false, mime: "application/pdf" };
    const pic = { id: "00000000-0000-4000-8000-00000000f002", name: "照片.png", size: 2048, inline: true, mime: "image/png" };
    const first = [wire(D1, 1, ANN, "早"), wire(D1, 2, ANN, "看这个", { kind: "file", attachment: pdf })];
    t.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 2 })], first);
    const { box, timers } = run(t);
    await settle();
    expect(attachmentsPerMessage(box.model)).toBe(1);
    const later = [wire(D1, 3, ANN, "", { kind: "file", attachment: pic }), wire(D1, 4, ANN, "好")];
    t.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 4, readSeq: 2 })], [...first, ...later]);
    t.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(2);
    expect(attachmentsPerMessage(box.model)).toBe(10);
    const view = toView(applySocial(box.model, emptySocial()), { now: Date.now() }).convs[D1].messages;
    expect(view.map((m) => [m.id, m.kind, m.text, m.caption, m.attachment?.name ?? null, m.attachments ?? null])).toEqual([
      ["m1", "text", "早", null, null, null],
      ["m2", "file", "报告.pdf", "看这个", "报告.pdf", null],
      ["m3", "image", "照片.png", "", "照片.png", null],
      ["m4", "text", "好", null, null, null],
    ]);
  });

  it("a failed ask leaves the connection as it is and the limit 1; the next connection asks again", async () => {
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
