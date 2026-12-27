// Agent social, the lists and the reads behind the social chat (plan A12a): a conversation I only watch as my Agent's owner is out of the main
// list, the unread filter and the total (it is on the Agent's page, under 参与的会话); a visitor's own are ordinary rows; the disclosure, the supervision
// line and the 主人 label come from the membership roles alone; the composer's reason is said by the service's code.
import { describe, expect, it } from "vitest";
import * as M from "../src/data/model.js";
import { ME } from "../src/data/identities.js";
import { toView } from "../src/data/viewmodel.js";
import { convSubtitle, convTitle, listedConvs, publishBlock, unreadTotal, waitingForMe } from "../src/state/selectors.js";
import { disclosureOf, isObserved, supervisionText, supervisorLabel } from "../src/state/social.js";
import { ANN, AG1, BO, ME_ID, PRINCIPALS, agentPrincipal, group, notice, syncOf, wire } from "./fixtures.js";

const AGB = "00000000-0000-4000-8000-0000000000b2"; // an Agent of BO's
const sid = (n) => `00000000-0000-4000-8000-${String(1000 + n).padStart(12, "0")}`;

/** A conversation I watch: my Agent AG1 with the visitor ANN. */
const watched = (n, fields = {}) => ({
  id: sid(n),
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: { ok: true },
  social: { participants: [AG1, ANN], agents: [{ id: AG1, ownerId: ME_ID }] },
  members: [
    { id: ANN, role: "speaker", isCreator: false },
    { id: AG1, role: "speaker", isCreator: false },
    { id: ME_ID, role: "observer", isCreator: false },
  ],
  lastSeq: 3,
  readSeq: 0,
  unread: 3,
  ...fields,
});
/** A conversation I speak in: BO's Agent AGB, watched by BO. */
const visiting = (n, fields = {}) => ({
  id: sid(n),
  type: "agent_social",
  title: null,
  myRole: "speaker",
  closed: false,
  canSend: { ok: true },
  social: { participants: [ME_ID, AGB], agents: [{ id: AGB, ownerId: BO }] },
  members: [
    { id: ME_ID, role: "speaker", isCreator: false },
    { id: AGB, role: "speaker", isCreator: false },
    { id: BO, role: "observer", isCreator: false },
  ],
  lastSeq: 2,
  readSeq: 0,
  unread: 2,
  ...fields,
});

const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }, { ...agentPrincipal(AGB), ownerId: BO, displayName: "小帮手", handle: "bo.helper" }];
function view(conversations, messages = [], social = { enabled: true }) {
  const sync = { ...syncOf(conversations, messages, PEOPLE), social };
  return { ...toView(M.applySync(M.initial(), sync)), agentContacts: null };
}

describe("the main list and the unread total", () => {
  it("a group I only watch keeps its row and a mark even with an older service that sent a count", () => {
    const chat = watched(1);
    const state = view([{ ...chat, social: { ...chat.social, kind: "group" } }, visiting(2)]);
    expect(listedConvs(state).find((c) => c.id === chat.id)).toMatchObject({ unread: 0, hasNew: true });
    expect(unreadTotal(state)).toBe(2);
  });

  for (const type of ["group", "agent_social"]) {
    const entry = (id, role, fields = {}) => group(id, {
      type, myRole: role, lastSeq: 4, readSeq: 0, joinedSeq: 1, seatVersion: 2, attentionAfterSeq: 2,
      ...(type === "agent_social" ? { social: { ...watched(1).social, kind: "group" } } : {}),
      ...fields,
    });
    it(`the two tab numbers include a member's messages and a request, never a watcher's mark (${type})`, () => {
      const member = entry(sid(1), "speaker", { unread: 2 });
      const watcher = entry(sid(2), "observer", { unread: 0, watchSeq: 4 });
      const state = view([member, watcher]);
      state.relations = { [`${BO}|${ME}`]: { status: "incoming", expiresAt: new Date(10000).toISOString() } };
      expect(listedConvs(state).map((c) => c.id).sort()).toEqual([member.id, watcher.id]);
      expect(state.convs[watcher.id]).toMatchObject({ unread: 0, hasNew: true });
      expect(unreadTotal(state)).toBe(2);
      expect(unreadTotal(state) + waitingForMe(state, 1000)).toBe(3);
      // A stale number on a watching row must not leak into the icon even for an ordinary group.
      state.convs[watcher.id].unread = 9;
      expect(unreadTotal(state)).toBe(2);
    });

    it(`a new stay starts with neither the old mark nor an earlier window, even if this device missed the exit (${type})`, () => {
      const id = sid(1);
      const old = entry(id, "observer", { unread: 0, watchSeq: 4 });
      const s = M.applySync(M.initial(), syncOf([old], [wire(id, 4, ANN)], PEOPLE));
      const again = entry(id, "observer", { joinedSeq: 8, attentionAfterSeq: 8, seatVersion: 1, lastSeq: 9, readSeq: 8, unread: 0, watchSeq: 0 });
      const back = notice(id, 9, "", { event: "member_joined", actorId: ANN, principalId: ME_ID });
      const fromSync = M.applySync(s, syncOf([again], [back], PEOPLE));
      expect(fromSync.messages[id].map((m) => m.seq)).toEqual([9]);
      expect(fromSync.conversations[id]).toMatchObject({ joinedSeq: 8, seatVersion: 1, unread: 0, watchSeq: 0 });
      expect(fromSync.stays[id]).toBe(1);
      const fromCatchup = M.applyCatchup(s, { messages: [back] }).state;
      expect(fromCatchup.messages[id].map((m) => m.seq)).toEqual([9]);
      expect(fromCatchup.conversations[id]).toMatchObject({ joinedSeq: 1, attentionAfterSeq: 8, seatVersion: 1, unread: 0, watchSeq: 0 });
      expect(fromCatchup.stays[id]).toBe(1);
    });

    it(`catch-up before sync on a missed leave and rejoin leaves joinedSeq to sync so earlier drafts and failed sends go (${type})`, () => {
      const id = sid(1);
      const old = entry(id, "observer", { unread: 0, watchSeq: 4 });
      let s = M.applySync(M.initial(), syncOf([old], [wire(id, 4, ANN)], PEOPLE));
      s = M.setDraft(s, id, "old stay draft");
      s = M.markFailed(M.markSending(s, { clientTxn: "old-fail", conversationId: id, text: "old failed", at: 1 }), "old-fail", { code: "network_error", reason: null });
      const back = notice(id, 9, "", { event: "member_joined", actorId: ANN, principalId: ME_ID });
      const again = entry(id, "observer", { joinedSeq: 8, attentionAfterSeq: 8, seatVersion: 1, lastSeq: 9, readSeq: 8, unread: 0, watchSeq: 0 });
      const caught = M.applyCatchup(s, { messages: [back] }).state;
      expect(caught.conversations[id]).toMatchObject({ joinedSeq: 1, attentionAfterSeq: 8, seatVersion: 1, unread: 0, watchSeq: 0 });
      const synced = M.applySync(caught, syncOf([again], [back], PEOPLE));
      expect(synced.conversations[id]).toMatchObject({ joinedSeq: 8, seatVersion: 1, unread: 0, watchSeq: 0 });
      expect(synced.drafts[id]).toBeUndefined();
      expect(synced.pending["old-fail"]).toBeUndefined();
    });

    it(`a message ahead of the new seat's snapshot counts once even when its push already arrived (${type})`, () => {
      const id = sid(1);
      const watcher = entry(id, "observer", { unread: 0, watchSeq: 4 });
      const member = entry(id, "speaker", { seatVersion: 3, attentionAfterSeq: 4, unread: 0 });
      const s = M.applySync(M.initial(), syncOf([watcher], [wire(id, 4, ANN)], PEOPLE));
      const pushed = M.applyMessage(s, wire(id, 5, ANN)).state;
      for (const caught of [M.applyConversation(pushed, member), M.applySync(pushed, syncOf([member], [wire(id, 4, ANN)], PEOPLE))]) {
        expect(caught.conversations[id]).toMatchObject({ position: 5, unread: 1, watchSeq: 0 });
        expect(M.applyMessage(caught, wire(id, 5, ANN)).state.conversations[id].unread).toBe(1);
      }
    });

    it(`a search page that gets ahead of the pushes gives a member one count and a watcher one mark (${type})`, () => {
      const id = sid(1);
      for (const role of ["speaker", "observer"]) {
        const chat = entry(id, role, { readSeq: 4, unread: 0, watchSeq: 0 });
        const s = M.applySync(M.initial(), syncOf([chat], [wire(id, 4, ANN)], PEOPLE));
        const ahead = [wire(id, 6, ANN), wire(id, 7, AG1, "", { ack: true })];
        // The page can meet the last held message straight away or sit beyond a hole until the fifth
        // message arrives. That one is mine: what asks for attention in all three orders is only the sixth.
        const fifth = wire(id, 5, ME_ID);
        const jump = (messages) => M.openWindow(s, id, { messages }, { focusSeq: 6, n: 1 });
        const gap = jump(ahead);
        expect(gap.conversations[id]).toMatchObject({ position: 4, unread: 0, watchSeq: 0 });
        for (const next of [jump([fifth, ...ahead]), M.applyMessage(gap, fifth).state, M.applyPosted(gap, fifth)]) {
          const reading = { position: 7, unread: role === "speaker" ? 1 : 0, watchSeq: role === "observer" ? 6 : 0 };
          expect(next.conversations[id]).toMatchObject(reading);
          expect(M.applyMessage(next, ahead[0]).state.conversations[id]).toMatchObject(reading);
        }
      }
    });

    it(`reads, catch-up and a failed read respect the seat, including a promotion with the same history (${type})`, () => {
      const id = sid(1);
      const watcher = entry(id, "observer", { unread: 0, watchSeq: 4 });
      const sync = { ...syncOf([watcher], [2, 3, 4].map((seq) => wire(id, seq, ANN)), PEOPLE), social: { enabled: true, groups: true } };
      let s = M.applySync(M.initial(), sync);
      const row = () => toView(s).convs[id];
      s = M.setRead(s, id, 3);
      expect(row()).toMatchObject({ unread: 0, hasNew: true });
      s = M.markReading(s, id, 4);
      expect(row().hasNew).toBe(false);
      s = M.markReadDone(s, id, null);
      expect(row().hasNew).toBe(true);
      s = M.setRead(s, id, 4);
      s = M.applyMessage(s, wire(id, 5, ME_ID)).state;
      s = M.applyMessage(s, wire(id, 6, AG1, "", { ack: true })).state;
      s = M.applyMessage(s, notice(id, 7, "", { event: "agent_pulled", ownerId: ME_ID, actorId: ME_ID })).state;
      expect(row().hasNew).toBe(false);
      s = M.applyMessage(s, notice(id, 8, "", { event: "agent_pulled", ownerId: ME_ID, actorId: ANN })).state;
      expect(row()).toMatchObject({ unread: 0, hasNew: true });
      s = M.setRead(s, id, 8);
      s = M.applyMessage(s, wire(id, 9, ANN), { pushed: false }).state;
      expect(row()).toMatchObject({ unread: 0, hasNew: true });
      const member = entry(id, "speaker", { seatVersion: 3, attentionAfterSeq: 9, lastSeq: 10, unread: 1, readSeq: 8 });
      s = M.applyConversation(s, member);
      expect(row().unread).toBe(1);
      s = M.applyMessage(s, wire(id, 10, ANN)).state; // Already in the new seat's count.
      expect(row().unread).toBe(1);
      s = M.markReadDone(M.markReading(s, id, 10), id, null);
      expect(row().unread).toBe(1); // Reading 9 did not cover a counted message.
      s = M.applyConversation(s, { ...watcher, seatVersion: 4, lastSeq: 10, watchSeq: 10 });
      s = M.applyConversation(s, member); // The older answer cannot bring back a number.
      expect(row()).toMatchObject({ unread: 0, hasNew: true });
      expect(s.messages[id].map((m) => m.seq)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it(`a watcher keeps the quiet mark when an optimistic read fails after a snapshot arrived in between (${type})`, () => {
      const id = sid(1);
      const base = entry(id, "observer", { readSeq: 4, unread: 0, watchSeq: 0 });
      let s = M.applySync(M.initial(), syncOf([base], [wire(id, 4, ANN)], PEOPLE));
      s = M.applyMessage(s, wire(id, 5, ANN)).state;
      expect(toView(s).convs[id]).toMatchObject({ unread: 0, hasNew: true });
      s = M.markReading(s, id, 5);
      expect(toView(s).convs[id].hasNew).toBe(false);
      // Both snapshots arrive behind the pushed fifth message while the read is still in flight:
      // full sync, and a seat refresh that carries the watcher role forward on a newer version.
      const synced = M.applySync(s, syncOf([base], [wire(id, 4, ANN)], PEOPLE));
      const seat = M.applyConversation(s, { ...base, seatVersion: 3 });
      for (const mid of [synced, seat]) {
        expect(toView(mid).convs[id]).toMatchObject({ unread: 0, hasNew: false });
        const failed = M.markReadDone(mid, id, null);
        expect(failed.conversations[id]).toMatchObject({ readSeq: 4, serverReadSeq: 4, watchSeq: 5, unread: 0 });
        expect(toView(failed).convs[id]).toMatchObject({ unread: 0, hasNew: true });
      }
    });
  }

  it("a conversation I watch is out of the list and the total, even with 3 unread; one I speak in is an ordinary row", () => {
    const state = view([watched(1), visiting(2), group("00000000-0000-4000-8000-0000000000c1")]);
    expect(isObserved(state.convs[sid(1)])).toBe(true);
    expect(listedConvs(state).map((c) => c.id)).toEqual(expect.not.arrayContaining([sid(1)]));
    expect(listedConvs(state).map((c) => c.id)).toContain(sid(2));
    expect(unreadTotal(state)).toBe(2 + (state.convs["00000000-0000-4000-8000-0000000000c1"].unread || 0));
  });

  it("105 conversations I watch stay out of the list and the total, and the ordinary ones are all in it", () => {
    const watching = Array.from({ length: 105 }, (_, i) => watched(10 + i, { unread: 7 }));
    const mine = Array.from({ length: 12 }, (_, i) => visiting(200 + i, { unread: 1 }));
    const state = view([...watching, ...mine]);
    expect(Object.keys(state.convs)).toHaveLength(117);
    expect(listedConvs(state)).toHaveLength(12);
    expect(listedConvs(state).every((c) => !isObserved(c))).toBe(true);
    expect(unreadTotal(state)).toBe(12);
  });
});

describe("the names, the disclosure, the supervision line and the 主人 label", () => {
  it("a visitor reads the disclosure with the owner's name; the title is the Agent's", () => {
    const state = view([visiting(1)]);
    const conv = state.convs[sid(1)];
    expect(convTitle(state, conv)).toBe("小帮手");
    expect(convSubtitle(state, conv)).toBe("Agent 对话");
    expect(disclosureOf(state, conv)).toBe("这是阿波的 Agent。阿波能看到你们的对话，也可能插话。");
  });

  it("the owner who watches reads the supervision line, never the disclosure", () => {
    const state = view([watched(1)]);
    const conv = state.convs[sid(1)];
    expect(supervisionText(state, conv)).toBe("你在旁观小助手和小安的对话。你发言时，对方会看到你是主人。");
    expect(convTitle(state, conv)).toBe("小助手和小安");
    expect(disclosureOf(state, conv)).toBe("");
  });

  it("a group I watch: that I can speak in it is said only while I can", () => {
    const group = { ...watched(1).social, kind: "group" };
    const said = (fields) => {
      const state = view([watched(1, { social: group, ...fields })], [], { enabled: true, groups: true });
      return supervisionText(state, state.convs[sid(1)]);
    };
    expect(said({})).toMatch(/都能看到对话，你可以直接发言.*。$/);
    expect(said({ removed: true })).toContain("你仍可旁观和发言。");
    for (const removed of [undefined, true]) {
      const shut = said({ removed, canSend: { ok: false, reason: "no_access" } });
      expect(shut).toMatch(removed ? /你仍可旁观。/ : /都能看到对话。$/);
      expect(shut).not.toContain("发言");
    }
  });

  it("two owners: the disclosure joins their names with 、, and each is labelled 「{A}的主人」", () => {
    const two = {
      ...visiting(1),
      myRole: "speaker",
      social: { participants: [ME_ID, AGB], agents: [{ id: AG1, ownerId: ANN }, { id: AGB, ownerId: BO }] },
      members: [
        { id: ME_ID, role: "speaker", isCreator: false },
        { id: AGB, role: "speaker", isCreator: false },
        { id: ANN, role: "observer", isCreator: false },
        { id: BO, role: "observer", isCreator: false },
      ],
    };
    const state = view([two]);
    const conv = state.convs[sid(1)];
    expect(disclosureOf(state, conv)).toBe("这是小安、阿波的 Agent。小安、阿波能看到你们的对话，也可能插话。");
    expect(supervisorLabel(state, conv, BO)).toBe("小帮手的主人");
    expect(supervisorLabel(state, conv, ANN)).toBe("小助手的主人");
    expect(supervisorLabel(state, conv, ME)).toBeNull();
  });

  it("only the membership role makes 主人: a speaker named 「主人」 gets none, the observer does, whatever either is called", () => {
    const named = [...PEOPLE.filter((p) => p.id !== ANN), { ...PRINCIPALS.find((p) => p.id === ANN), displayName: "主人" }];
    const sync = { ...syncOf([watched(1)], [wire(sid(1), 1, ANN, "你好"), wire(sid(1), 2, ME_ID, "我在")], named), social: { enabled: true } };
    const state = toView(M.applySync(M.initial(), sync));
    const conv = state.convs[sid(1)];
    expect(supervisorLabel(state, conv, ANN)).toBeNull();
    expect(supervisorLabel(state, conv, ME)).toBe("主人");
    expect(supervisorLabel(state, conv, AG1)).toBeNull();
  });
});

describe("the composer's reason, by the service's code", () => {
  const blockOf = (reason, conv = visiting(1)) => {
    const state = view([{ ...conv, canSend: { ok: false, reason } }]);
    return publishBlock(state, state.convs[conv.id])?.text;
  };
  it("says the reason once for each code, and nothing when sending is allowed", () => {
    expect(blockOf("no_access")).toBe("你现在不能和小帮手聊天了。");
    expect(blockOf("agent_unavailable")).toBe("这个 Agent 现在不可用。");
    // (A block of someone else's, or none I can see: the same sentence as a stop. My own block of the Agent says what to do.)
    expect(blockOf("blocked")).toBe("你现在不能和小帮手聊天了。");
    expect(blockOf("agent_deleted")).toBe("这个 Agent 已删除，聊天记录仍可查看。");
    expect(blockOf("no_access", watched(2))).toBe("这段对话已结束，不能再发送消息。");
    expect(blockOf("blocked", watched(2))).toBe("这段对话已结束，不能再发送消息。");
    expect(blockOf("account_unavailable", watched(2))).toBe("对方的账号目前无法使用，不能发送新消息。已有历史仍可查看。");
    const open = view([visiting(1)]);
    expect(publishBlock(open, open.convs[sid(1)])).toBeNull();
  });
  it("my own block of the Agent says so and what ends it", () => {
    const state = { ...view([{ ...visiting(1), canSend: { ok: false, reason: "blocked" } }]), blocks: [{ by: ME, target: AGB }] };
    expect(publishBlock(state, state.convs[sid(1)]).text).toBe("你拉黑了小帮手。解除拉黑后才能再聊。");
  });
  it("my own block of the person whose Agent it is says that", () => {
    const state = { ...view([{ ...visiting(1), canSend: { ok: false, reason: "blocked" } }]), blocks: [{ by: ME, target: BO }] };
    expect(publishBlock(state, state.convs[sid(1)]).text).toBe("你拉黑了阿波，也就不能和小帮手聊天了。");
  });
  it("never names whose stop or block it was: the same sentence whatever ended it", () => {
    const state = view([visiting(1, { canSend: { ok: false, reason: "no_access" } })]);
    const text = publishBlock(state, state.convs[sid(1)]).text;
    expect(text).not.toMatch(/停止|拉黑|对方/);
  });
});

it("a muted chat keeps all its unread inside but only calls to me follow live arrivals, a failed read and an unmute on another device", () => {
  const id = sid(10);
  const entry = group(id, { muted: true, lastSeq: 40, unread: 40, unreadMentions: 1 }); // (the call is older than the lines held)
  let s = M.applySync(M.initial(), syncOf([entry], Array.from({ length: 30 }, (_, i) => wire(id, 11 + i, ANN)), PEOPLE));
  const check = (inside, tab) => {
    const v = toView(s);
    expect(v.convs[id].unread).toBe(inside);
    expect(unreadTotal(v)).toBe(tab);
  };
  check(40, 1);
  const arrived = (seq, who) => {
    s = M.applyMessage(s, { ...wire(id, seq, ANN), mentions: [{ id: who, start: 0, length: 2 }] }).state;
  };
  arrived(41, BO);
  arrived(42, ME_ID);
  arrived(43, BO);
  check(43, 2);
  s = M.markReading(s, id, 43);
  check(0, 0);
  // Failed: what is held shows at once, the service says the rest.
  s = M.markReadDone(s, id, null);
  check(33, 1);
  expect(s.conversations[id].recount).toBe(true);
  s = M.applyConversation(s, { ...entry, lastSeq: 43, unread: 43, unreadMentions: 2 });
  check(43, 2);
  s = M.applyConversation(s, { ...entry, muted: false, seatVersion: 2, lastSeq: 43, unread: 43 });
  check(43, 43);
});
