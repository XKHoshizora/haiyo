// What the page asks to find things in a chat (docs/design/2026-12-31-find-in-chat.md), answered for a service that has no such routes yet, from
// the messages it does give; where it has them, nothing is answered here. To be deleted once it does.
import { expect } from "@playwright/test";

/** The suite's time zone (playwright.config.mjs), in which a day of the calendar is one. */
const dayOf = (iso) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date(iso));
const filesOf = (m) => [...(m.attachments ?? (m.attachment ? [m.attachment] : [])), ...(m.files ?? [])];
const linkIn = (m) => /(?:https?:\/\/|www\.)\S+/.exec(m.text ?? "")?.[0];
const KINDS = { picture: (m) => filesOf(m).some((f) => f.inline), file: (m) => filesOf(m).some((f) => !f.inline), link: linkIn };

async function messagesOf(person, conversationId) {
  const all = [];
  for (let before = null; ; ) {
    const res = await person.request.get(`/api/conversations/${conversationId}/messages?limit=50${before ? `&before=${before}` : ""}`);
    expect(res.status()).toBe(200);
    const page = await res.json();
    all.unshift(...page.messages);
    before = page.nextBefore;
    if (!before) return all;
  }
}

export async function findRoutes(person, conversationId) {
  const month = dayOf(new Date().toISOString()).slice(0, 7);
  if ((await person.request.get(`/api/conversations/${conversationId}/days?month=${month}`)).status() !== 404) return;
  const context = person.context;
  await context.route(/\/api\/conversations\/[^/]+\/search\?/, async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const [kind, from, before] = [asked.get("kind"), asked.get("from"), Number(asked.get("before") ?? Infinity)];
    if (!kind && !from) return route.continue();
    const words = (asked.get("q") ?? "").toLowerCase();
    const hits = (await messagesOf(person, conversationId))
      .filter((m) => m.senderId && m.seq < before && (!kind || KINDS[kind](m)) && (!from || m.senderId === from))
      .filter((m) => [m.text, ...filesOf(m).map((f) => f.name)].join(" ").toLowerCase().includes(words))
      .reverse();
    const messages = hits.slice(0, Number(asked.get("limit")));
    const more = messages.length < hits.length;
    const links = kind === "link" ? { links: Object.fromEntries(messages.map((m) => [m.seq, linkIn(m)])) } : {};
    return route.fulfill({ json: { messages, principals: {}, nextBefore: more ? messages.at(-1).seq : null, lookedTo: more ? messages.at(-1).createdAt : null, ...links } });
  });
  await context.route(/\/api\/conversations\/[^/]+\/days\?/, async (route) => {
    const said = (await messagesOf(person, conversationId)).filter((m) => m.senderId);
    const days = new Map();
    for (const m of said) if (!days.has(dayOf(m.createdAt))) days.set(dayOf(m.createdAt), m.seq);
    const wanted = new URL(route.request().url()).searchParams.get("month");
    return route.fulfill({ json: { days: [...days].filter(([day]) => day.startsWith(wanted)).map(([day, seq]) => ({ day, seq })), first: said[0] ? dayOf(said[0].createdAt).slice(0, 7) : null } });
  });
  await context.route(/\/api\/pictures\/[^/]+\/small$/, async (route) => {
    const whole = await person.request.get(route.request().url().replace("/api/pictures/", "/api/attachments/").replace(/\/small$/, ""));
    return route.fulfill({ status: whole.status(), contentType: whole.headers()["content-type"], body: await whole.body() });
  });
}
