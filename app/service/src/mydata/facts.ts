import type { FastifyInstance } from "fastify";
import { usageView } from "../accounts/routes.ts";
import { personZone } from "../accounts/zone.ts";
import { ownAgents } from "../agents/routes.ts";
import { NO_GROUP_TITLE } from "../agents/runtime/prompt.ts";
import { timersOfAgent } from "../agents/timers/routes.ts";
import { agentRoom, learnedView, ownerRoom } from "../memory/routes.ts";
import { listProviders } from "../providers/store.ts";
import { accountView, type Principal } from "../session.ts";
import { contactsOfAgent } from "../social/agent-contacts.ts";
import { socialView } from "../social/friends.ts";
import { friendsOf } from "../social/friendships.ts";
import { syncView, type SyncConversation } from "../sync/read.ts";
import { whoIs, type Names, type Who } from "./lines.ts";

export type Reading = Pick<FastifyInstance["deps"], "db" | "config" | "webEngine">;

/**
 * Everything of a person that is no message, as the app shows it to them (docs/design/2026-12-24-my-data.md): read by the functions the
 * app's own routes answer with, never by a statement of its own, and of what they give only what is named here. Ids stay out: they say
 * nothing to a person, and other people's are not theirs to hand on.
 */
export async function readFacts(deps: Reading, me: Principal) {
  const { db, config } = deps;
  const zone = await personZone(db, me.id);
  const account = await accountView(deps, me);
  const social = await socialView(db, me.id);
  const agents = await ownAgents(deps, me.id);
  const now = new Date();
  const friendships = (await friendsOf(db, me.id, null, { start: now, end: now, spent: false }))?.friends ?? [];
  const about = await ownerRoom(deps, me.id);
  const usage = await usageView(deps, me.id);
  const services = await listProviders(db, me.id);

  const agentName = new Map(agents.map((a) => [a.id, a.name]));
  const siteModel = (id: string): string => config.siteModels.find((m) => m.id === id)?.label ?? id;
  const noted = (n: Awaited<ReturnType<typeof ownerRoom>>["notes"][number]) => ({ text: n.text, vault: n.vault, from: n.source.title ?? undefined, at: n.updatedAt });

  const mine = [];
  for (const a of agents) {
    const room = await agentRoom(deps, a.id);
    const learned = await learnedView(deps, { ...a, ownerId: me.id });
    // (Its page lists no reminder and nobody to talk to once it is deleted; its notes are still the owner's to read.)
    const timers = a.deleted ? [] : await timersOfAgent(db, me.id, a.id);
    const contacts = a.deleted ? null : await contactsOfAgent(db, me.id, a.id);
    mine.push({
      name: a.name,
      handle: a.handle,
      made: a.createdAt,
      ...(a.deleted ? { deleted: true } : {}),
      ...(a.external ? { external: a.external.mark } : {}),
      intro: a.intro,
      field: a.field,
      persona: a.persona,
      look: a.look?.description ?? "",
      callsYou: a.ownerAppellation,
      callsOthers: a.appellations.map((c) => ({ who: c.name ?? "", ...(c.handle === null ? {} : { handle: c.handle }), as: c.appellation })),
      settings: {
        model: a.model === null ? null : a.model.source === "site" ? siteModel(a.model.id) : a.model.model,
        replies: a.replyMode,
        inGroups: a.groupMentions,
        joinsIn: a.proactive,
        memory: a.memory,
        asksBeforeNoting: a.memoryAsk,
        sharesNotesAboutYou: a.sharedNotes,
        whispersWhatItFindsElsewhere: a.whisperElsewhere,
        ...(contacts ? { mayBeAdded: contacts.policy } : {}),
      },
      notes: room.notes.map(noted),
      heard: room.hearsay.map((h) => ({ text: h.text, who: h.speakerName, ...(h.speakerHandle === null ? {} : { handle: h.speakerHandle }), ...(h.group ? { group: h.group.title ?? NO_GROUP_TITLE } : {}), at: h.saidAt })),
      learned: learned.items.map((i) => ({ text: i.text, vault: i.vault, at: i.at })),
      waysOfSpeaking: [...(learned.manners?.active ?? []).map((m) => ({ text: m.text, said: m.said, inUse: true })), ...(learned.manners?.watching ?? []).map((m) => ({ text: m.text, said: m.said, inUse: false }))],
      reminders: timers.map((t) => ({ what: t.what ?? "", rule: t.rule, where: t.where.own ? undefined : (t.where.title ?? undefined), state: t.state, next: t.next })),
      friends: friendships.filter((f) => f.agentId === a.id).map((f) => ({ name: f.friend.displayName, handle: f.friend.handle, owner: f.friend.ownerName, since: f.since })),
      contacts: (contacts?.rows ?? []).filter((r) => r.state !== "ended").map((r) => ({ name: r.subject.displayName, handle: r.subject.handle, state: r.state, since: r.since })),
    });
  }

  return {
    made: now.toISOString(),
    timeZone: zone,
    me: { name: account.displayName, handle: account.handle, email: account.email },
    settings: {
      newNotes: account.newNotes,
      tidiesNotesDaily: account.dream,
      notesLanguage: account.memoryLanguage,
      notesModel: account.memoryModel === null ? null : account.memoryModel.source === "site" ? siteModel(account.memoryModel.id) : account.memoryModel.model,
      notifications: account.notificationDetail,
    },
    friends: social.friends.map(person),
    requests: { received: social.incoming.map((r) => ({ ...person(r.principal), at: r.createdAt })), sent: social.outgoing.map((r) => ({ ...person(r.principal), at: r.createdAt })) },
    blocked: social.blocked.map(person),
    notesAboutYou: about.notes.map(noted),
    mayBeTold: (about.permits ?? []).map((p) => ({ who: person(p.person), matter: p.matter, words: p.words, at: p.createdAt })),
    agents: mine,
    modelServices: services.map((s) => ({ name: s.name, hasKey: true })),
    points: {
      balance: usage.balance,
      freeToday: { allowance: usage.free.allowance, used: usage.free.used },
      notesToday: { allowance: usage.memory.allowance, used: usage.memory.used },
      lastSevenDays: [
        ...usage.recent.map((r) => ({
          agent: r.agentId === null ? undefined : agentName.get(r.agentId),
          for: r.purpose,
          model: r.label ?? (r.source === "site" ? siteModel(r.model) : r.model),
          replies: r.replies,
          points: r.points,
          ...(r.paidBy ? { paidBy: r.paidBy } : {}),
        })),
        ...(usage.recentWeb ?? []).map((r) => ({ agent: r.agentId === null ? undefined : agentName.get(r.agentId), for: "web" as const, times: r.searches, points: r.points })),
        ...(usage.recentPictures ?? []).map((r) => ({ agent: agentName.get(r.agentId), for: "picture" as const, times: r.pictures, points: r.points })),
      ],
    },
  };
}
export type Facts = Awaited<ReturnType<typeof readFacts>>;

const person = (p: { displayName: string; handle: string; remark?: string }) => ({ name: p.remark ?? p.displayName, ...(p.remark === undefined ? {} : { ownName: p.displayName }), handle: p.handle });

export interface Chat {
  id: string;
  title: string;
  kind: "person" | "group" | "agent" | "agents";
  members: Who[];
  made: string;
  /** When something was last said, of what the person may read; null: nothing yet. */
  last: string | null;
}

/** The person's chats, the latest first, as their list has them, and the names of everybody in them. */
export async function readChats(deps: Reading, me: string): Promise<{ chats: Chat[]; names: Names }> {
  const view = await syncView(deps.db, me, deps.config);
  const people = new Map(view.principals.map((p) => [p.id, whoIs(p)]));
  const names: Names = (id) => (id ? people.get(id) : undefined);
  const last = new Map<string, string>();
  for (const m of view.messages) last.set(m.conversationId, m.createdAt);
  const chats = view.conversations.map((c): Chat => ({
    id: c.id,
    title: titleOf(c, me, names),
    kind: c.type === "direct" ? "person" : c.type === "agent" ? "agent" : c.type === "group" || c.social?.kind === "group" ? "group" : "agents",
    members: c.members.flatMap((m) => names(m.id) ?? []),
    made: c.createdAt,
    last: last.get(c.id) ?? null,
  }));
  return { chats: chats.sort((a, b) => Date.parse(b.last ?? b.made) - Date.parse(a.last ?? a.made)), names };
}

function titleOf(c: SyncConversation, me: string, names: Names): string {
  if (c.type === "group" || c.social?.kind === "group") return c.title || NO_GROUP_TITLE;
  const others = c.type === "direct" ? [c.peerId] : c.type === "agent" ? [c.agentId] : (c.social?.participants ?? []).filter((id) => id !== me);
  return others.map((id) => names(id)?.name ?? "已退出的成员").join(" 和 ");
}
