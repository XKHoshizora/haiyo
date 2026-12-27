// The acceptance site's scenario runner for an errand to a person (托办找真人): it plays the scenarios a designer wrote (the step shapes of
// .superpowers/sdd/2026-11-22-polish/etp-accept-codex-prompt.md) in real browsers against the acceptance site, one browser context per
// person, and writes what each person saw: screenshots and transcripts read from the page by role, label and the classes the components
// draw (app/web/src/pages/ErrandCard.jsx, ErrandQuestion.jsx, Messages.jsx, ChatView.jsx, Composer.jsx).
//
//   E2E_BASE_URL=https://test.haiyo.org node e2e/accept/person-runner.mjs <scenarios.json> <out dir> [--only s01,s03] [--width 402]
//
// Accounts come from the environment only (ACCEPT_<KEY>_EMAIL / ACCEPT_<KEY>_PASSWORD, KEY = LIN 小林, ZHE 阿哲, ZHOU 小周); they are typed
// into the site's sign-in form and nowhere else, and never printed, logged or written (every string written is also scrubbed of them). No
// trace, no video. The runner only signs in, reads, sends the messages the steps say and presses the errand buttons the steps name.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import { chatPane, composer, goTo, listRow, messageList, messagesWith, rail, signInUi } from "../support/app.mjs";

// ── Arguments and the site.

const SITE_HOST = "test.haiyo.org";
const PEOPLE = [
  { key: "LIN", name: "小林" },
  { key: "ZHE", name: "阿哲" },
  { key: "ZHOU", name: "小周" },
];
const BY_NAME = new Map(PEOPLE.map((p) => [p.name, p]));

function parseArgs(argv) {
  const positional = [];
  let only = null;
  let width = 402;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--only") only = new Set(String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith("--only=")) only = new Set(a.slice(7).split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--width") width = Number(argv[++i]);
    else if (a.startsWith("--width=")) width = Number(a.slice(8));
    else positional.push(a);
  }
  if (positional.length < 2) throw new Error("usage: node e2e/accept/person-runner.mjs <scenarios.json> <out dir> [--only s01,s03] [--width 402]");
  if (!Number.isFinite(width) || width < 280 || width > 2000) throw new Error("--width must be a number of CSS pixels (280–2000)");
  return { file: positional[0], out: positional[1], only, width: Math.round(width) };
}

function siteBase() {
  const raw = (process.env.E2E_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`E2E_BASE_URL must be https://${SITE_HOST}`);
  }
  if (url.host !== SITE_HOST || url.protocol !== "https:") throw new Error(`refusing to run: E2E_BASE_URL's host must be exactly ${SITE_HOST} (https)`);
  return url.origin;
}

/** The secrets of the environment, to scrub from every string the runner writes or prints. */
const SECRETS = [];
function credentialsOf(key) {
  const email = process.env[`ACCEPT_${key}_EMAIL`] ?? "";
  const password = process.env[`ACCEPT_${key}_PASSWORD`] ?? "";
  for (const s of [email, password]) if (s.length >= 3) SECRETS.push(s);
  return email && password ? { email, password } : null;
}
function redact(value) {
  if (typeof value !== "string") return value;
  let s = value;
  for (const secret of SECRETS) s = s.split(secret).join("[redacted]");
  return s;
}
/** JSON with every string scrubbed. */
const safeJson = (value) => JSON.stringify(value, (_k, v) => (typeof v === "string" ? redact(v) : v), 2);
const say = (line) => console.log(redact(line));
const errText = (err) => redact(String(err?.message ?? err)).split("\n").slice(0, 6).join("\n");

// ── Small waits.

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** The short settle after a step (no other fixed sleeps: waits poll). */
const SETTLE_MS = 800;
/** Polls `probe` (resolving to a truthy value when done) every `every` ms up to `maxMs`; resolves with its value, or null at the limit. */
async function pollFor(probe, maxMs, every = 1000) {
  const end = Date.now() + maxMs;
  for (;;) {
    let value = null;
    try {
      value = await probe();
    } catch {
      value = null;
    }
    if (value) return value;
    if (Date.now() >= end) return null;
    await pause(Math.min(every, Math.max(50, end - Date.now())));
  }
}
const visible = (locator) => locator.isVisible().catch(() => false);

// ── Navigation (phone: one pane at a time).

/** On a phone, from an open conversation (or an Agent's page) back to the list, in-app. */
async function toList(page) {
  for (const name of ["返回列表", "返回我的 Agent"]) {
    const up = page.getByRole("button", { name, exact: true });
    if (await visible(up.first())) await up.first().click().catch(() => {});
  }
}

/** The rail's section, reached from wherever the page is. */
async function section(page, name) {
  if (!(await visible(rail(page)))) await toList(page);
  await goTo(page, name);
}

/**
 * Opens the conversation titled `title` from the 消息 list (exact title); when it is already the open pane nothing moves. Resolves with its
 * pane, or null when no such row appears within `waitMs` (polled: the list is live).
 */
async function openConv(page, title, waitMs = 8000) {
  const pane = chatPane(page, title);
  if (await visible(pane)) return pane;
  await section(page, "消息");
  const row = await pollFor(async () => {
    const r = listRow(page, title).first();
    return (await visible(r)) ? r : null;
  }, waitMs, 700);
  if (!row) return null;
  await row.click();
  return (await pollFor(() => visible(pane), 10_000, 250)) ? pane : null;
}

/** The highest stored seq drawn in a conversation pane (its rows' `data-msg` `m<seq>`), 0 when none. */
async function maxSeq(chat) {
  return messageList(chat)
    .evaluate((list) => Math.max(0, ...[...list.querySelectorAll(":scope > li[data-msg]")].map((li) => Number(/^m(\d+)$/.exec(li.dataset.msg)?.[1] ?? 0))))
    .catch(() => 0);
}

// ── Reading a conversation (the transcript).

/** Everything the transcript keeps of an open conversation pane, in DOM order. */
async function readPane(chat) {
  return chat.evaluate((sectionEl) => {
    const clean = (s) => (s ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const text = (el) => (el ? clean(el.innerText) : "");
    const buttons = (el) => [...el.querySelectorAll("button, a[href]")].filter((b) => b.getClientRects().length > 0).map((b) => clean(b.getAttribute("aria-label") || b.innerText)).filter(Boolean);
    const seqOf = (li) => {
      const m = /^m(\d+)$/.exec(li.dataset.msg ?? "");
      return m ? Number(m[1]) : null;
    };
    const out = {
      title: text(sectionEl.querySelector(".chat-head h2")),
      subtitle: text(sectionEl.querySelector(".chat-head .chat-sub")),
      note: text(sectionEl.querySelector('[data-testid="social-note"]')) || null,
      notices: [...sectionEl.querySelectorAll(":scope > .notice")].map(text),
      banner: null,
      items: [],
      composer: null,
    };
    const banner = sectionEl.querySelector('[data-testid="errand-banner"]');
    if (banner) out.banner = { text: text(banner.querySelector(".notice-body")), buttons: buttons(banner), alert: text(banner.querySelector('[role="alert"]')) || null };
    const list = sectionEl.querySelector('[data-testid="message-list"]');
    for (const li of list ? list.children : []) {
      if (li.getAttribute("aria-hidden") === "true" && !li.textContent.trim()) continue;
      const seq = seqOf(li);
      const question = li.querySelector(".errand-question");
      const card = li.querySelector(".errand-card");
      if (question) {
        const foot = question.querySelector(".errand-foot-state");
        out.items.push({
          seq,
          kind: "card",
          card: "question",
          from: null,
          name: question.getAttribute("aria-label"),
          head: text(question.querySelector(".errand-who")),
          text: text(question.querySelector(".errand-opening")),
          state: text(foot),
          buttons: buttons(question),
          alert: text(question.querySelector('[role="alert"]')) || null,
          tags: [],
        });
        continue;
      }
      if (card) {
        const holding = Boolean(card.querySelector(":scope > .errand-foot .errand-countdown"));
        const supplement = card.querySelector(".errand-supplement");
        const foot = card.querySelector(":scope > .errand-foot");
        out.items.push({
          seq,
          kind: holding ? "preview" : "card",
          card: "owner",
          from: null,
          name: card.getAttribute("aria-label"),
          head: [text(card.querySelector(".errand-who-1")), text(card.querySelector(".errand-who-2"))].filter(Boolean),
          drafting: text(card.querySelector(".errand-drafting")) || null,
          text: text(card.querySelector(":scope > .errand-body .errand-opening")),
          unsent: Boolean(card.querySelector(".errand-opening-unsent")),
          chips: [...card.querySelectorAll(".errand-chips .errand-chip")].map(text),
          notes: text(card.querySelector(".errand-notes")) || null,
          supplement: supplement
            ? { text: text(supplement.querySelector(".errand-opening")), state: text(supplement.querySelector(".errand-foot-state")), buttons: buttons(supplement) }
            : null,
          state: foot ? text(foot.querySelector(".errand-foot-state")) : "",
          buttons: foot ? buttons(foot) : [],
          alert: text(card.querySelector(':scope > [role="alert"]')) || null,
          hint: text(li.querySelector(".errand-hint")) || null,
          tags: [],
        });
        continue;
      }
      if (li.classList.contains("msg-system")) {
        out.items.push({ seq, kind: "line", from: null, text: text(li), tags: li.classList.contains("errand-line") ? ["errand-line"] : [] });
        continue;
      }
      if (li.classList.contains("msg") || li.classList.contains("streaming")) {
        const meta = li.querySelector(".msg-meta");
        const report = li.querySelector(".errand-report");
        const bubble = li.querySelector(".bubble");
        let body = "";
        let quote = null;
        if (bubble) {
          const copy = bubble.cloneNode(true);
          const bq = copy.querySelector("blockquote");
          if (bq) {
            quote = clean(bq.innerText);
            bq.remove();
          }
          const label = copy.querySelector(".errand-report-label");
          if (label) label.remove();
          body = clean(copy.innerText);
        } else body = text(li.querySelector(".msg-main"));
        const tags = [...(meta?.querySelectorAll(".tag") ?? [])].map(text);
        if (report) tags.push(`转述:${text(report.querySelector(".errand-report-label"))}`);
        if (li.classList.contains("streaming")) tags.push("streaming");
        const foot = li.querySelector(".msg-foot");
        const footText = foot ? [...foot.children].filter((c) => !c.matches(".msg-action, .msg-copy")).map(text).filter(Boolean) : [];
        out.items.push({
          seq,
          kind: "message",
          from: text(meta?.querySelector("strong")) || null,
          mine: li.classList.contains("mine"),
          owner: text(meta?.querySelector(".owner")) || null,
          time: meta?.querySelector("time")?.getAttribute("datetime") ?? null,
          text: body,
          quote,
          tags,
          foot: footText,
          lookups: text(li.querySelector(".msg-main > .reply-lookups, .msg-main > .lookups")) || null,
        });
        continue;
      }
      const other = text(li);
      if (other) out.items.push({ seq, kind: "line", from: null, text: other, tags: ["other"] });
    }
    const box = sectionEl.querySelector('textarea[aria-label="消息内容"]');
    const chip = sectionEl.querySelector(".errand-reply-chip");
    const quoteChip = [...sectionEl.querySelectorAll(".reply-chip")].find((c) => !c.classList.contains("errand-reply-chip"));
    out.composer = {
      present: Boolean(box),
      disabled: box ? box.disabled : null,
      placeholder: box ? box.getAttribute("placeholder") : null,
      draft: box ? box.value : null,
      chip: chip ? text(chip) : null,
      quote: quoteChip ? text(quoteChip) : null,
      hints: [...sectionEl.querySelectorAll(".composer-hint")].map(text),
    };
    return out;
  });
}

/** The page's toast, if one shows. */
const toastOf = (page) => page.locator(".toast-region .toast").allInnerTexts().catch(() => []);

/** What was on screen (for a failed step): the open pane's text, or the page's, cut short. */
async function onScreen(page) {
  const texts = await page
    .evaluate(() => {
      const panes = [...document.querySelectorAll("section.chat, section.page, main")].filter((el) => el.getClientRects().length > 0);
      const el = panes[0] ?? document.body;
      return (el.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    })
    .catch(() => "");
  return redact(texts).slice(-2000);
}

// ── The people.

/** One signed-in person: their context, page and own Agents' names. */
async function signIn(browser, base, person, width) {
  const credentials = credentialsOf(person.key);
  if (!credentials) return { ...person, ready: false, why: `ACCEPT_${person.key}_EMAIL / ACCEPT_${person.key}_PASSWORD are not set` };
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width, height: 874 },
    locale: "zh-CN",
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(`${base}/signin`);
  // The password goes into this origin's sign-in form only.
  const here = new URL(page.url());
  if (here.origin !== base) {
    await context.close();
    return { ...person, ready: false, why: "the sign-in page is not on the acceptance site's origin" };
  }
  if (!(await visible(rail(page)))) {
    const form = await pollFor(() => visible(page.getByLabel("密码", { exact: true })), 20_000, 300);
    if (!form || new URL(page.url()).origin !== base) {
      await context.close();
      return { ...person, ready: false, why: "the sign-in form did not show" };
    }
    await signInUi(page, credentials);
    const inside = await pollFor(() => visible(rail(page)), 30_000, 500);
    if (!inside) {
      const alert = await page.getByRole("alert").allInnerTexts().catch(() => []);
      await context.close();
      return { ...person, ready: false, why: redact(`sign-in did not reach the app${alert.length ? `: ${alert.join(" / ")}` : ""}`) };
    }
  }
  const agents = await ownAgents(page);
  return { ...person, ready: true, context, page, agents };
}

/**
 * The person's OWN Agents, by name, in the order 我的 Agent lists them: the rail's 「Agent」 section lists only the Agents the person owns
 * (its note says 「这里只列出你拥有的 Agent。」); its live rows are `ul.agent-rows > li > button.row` (a deleted Agent's row is `.quiet`
 * and waits behind 「已删除（n）」, not opened here). Waits until the list is loaded (no 「正在读取…」 row).
 */
async function ownAgents(page) {
  await section(page, "Agent");
  const names = await pollFor(async () => {
    const rows = page.locator("ul.agent-rows > li > button.row:not(.quiet)");
    const empty = await visible(page.locator("ul.agent-rows .rows-empty"));
    const n = await rows.count();
    if (empty) return [];
    if (n === 0) return null;
    const loading = await page.locator("ul.agent-rows").getByText("正在读取…").count();
    if (loading > 0) return null;
    return rows.locator(".row-name").allInnerTexts();
  }, 30_000, 700);
  await section(page, "消息").catch(() => {});
  return (names ?? []).map((s) => s.trim()).filter(Boolean);
}

// ── A scenario's roles.

const A_CARDS = new Set(["立即发送", "撤回", "wait"]);
const P_CARDS = new Set(["不回答", "撤销", "回复这个问题"]);
const isOwnerStep = (s) => s.who && (s.to === "own_agent" || s.to === "watching" || s.end === true || typeof s.reply_under_report === "string" || A_CARDS.has(s.card));
const isFriendStep = (s) => s.who && (s.to === "question" || P_CARDS.has(s.card));

/** `{X_of_阿哲}`, `{X2_of_阿哲}` → the person's first / second own Agent. Unknown → left as written (and noted). */
function substitute(textIn, people, missing) {
  return String(textIn ?? "").replace(/\{X(\d*)_of_([^}]+)\}/g, (whole, n, who) => {
    const person = people.get(who);
    const index = n === "" ? 0 : Number(n) - 1;
    const name = person?.agents?.[index];
    if (!name) {
      missing.add(whole);
      return whole;
    }
    return name;
  });
}

/** Which people a scenario involves, who A is, which of A's Agents it needs. */
function rolesOf(scenario) {
  const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
  const owner = steps.find(isOwnerStep)?.who ?? null;
  const askedBySteps = [];
  for (const s of steps) if (isFriendStep(s) && s.who !== owner && !askedBySteps.includes(s.who)) askedBySteps.push(s.who);
  // A friend A names in what A says (A's words to A's Agent, or under a report) is also read: an errand may go to them with no step of theirs.
  const named = [];
  for (const s of steps) {
    if (s.who !== owner) continue;
    const words = [s.say, s.reply_under_report].filter((w) => typeof w === "string").join(" ");
    for (const p of PEOPLE) if (p.name !== owner && words.includes(p.name) && !askedBySteps.includes(p.name) && !named.includes(p.name)) named.push(p.name);
  }
  const friends = [...askedBySteps, ...named];
  let agentsNeeded = 1;
  for (const s of steps) if (Number.isInteger(s.agent) && s.agent > agentsNeeded) agentsNeeded = s.agent;
  const text = JSON.stringify(steps);
  for (const m of text.matchAll(/\{X(\d+)_of_[^}]+\}/g)) agentsNeeded = Math.max(agentsNeeded, Number(m[1]));
  const neededOf = new Map();
  for (const m of text.matchAll(/\{X(\d*)_of_([^}]+)\}/g)) neededOf.set(m[2], Math.max(neededOf.get(m[2]) ?? 0, m[1] === "" ? 1 : Number(m[1])));
  if (owner) neededOf.set(owner, Math.max(neededOf.get(owner) ?? 0, agentsNeeded));
  const involved = [...new Set([owner, ...friends, ...steps.map((s) => s.who)].filter(Boolean))];
  return { owner, friends, askedBySteps, involved, neededOf };
}

// ── The runner of one scenario.

class Run {
  constructor({ scenario, people, out }) {
    this.scenario = scenario;
    this.people = people; // name → person
    this.out = out;
    this.roles = rolesOf(scenario);
    this.ownerName = this.roles.owner;
    this.agentIndex = 1; // A's Agent being talked to (1-based)
    this.sentIndex = null; // A's Agent whose card was last sent / let go (P's conversation is with it)
    this.agentsUsed = new Set([1]);
    this.marks = new Map(); // `${person}|${title}` → seq
    this.lastAction = null; // { person, title }
    this.result = { id: scenario.id, title: scenario.title, why: scenario.why, expect: scenario.expect, status: "ran", reason: null, substitutions: {}, cleanup: [], steps: [], captures: [] };
    this.missing = new Set();
  }

  get owner() {
    return this.people.get(this.ownerName);
  }
  agentName(index = this.agentIndex) {
    return this.owner?.agents?.[index - 1] ?? null;
  }
  /** The Agent P's conversation is with: the one whose card A last sent, else the one A talks to. */
  friendAgentName() {
    return this.agentName(this.sentIndex ?? this.agentIndex);
  }
  watchTitle(agentName, friendName) {
    return `${agentName}和${friendName}`;
  }
  markKey(person, title) {
    return `${person}|${title}`;
  }

  /** Opens A's conversation with A's Agent `index`. */
  async ownerChat(index = this.agentIndex) {
    const name = this.agentName(index);
    if (!name) throw new Error(`${this.ownerName} has no Agent number ${index}`);
    const pane = await openConv(this.owner.page, name);
    if (pane) return pane;
    // (Not in the list: from 我的 Agent → the Agent → 进入查看.)
    const page = this.owner.page;
    await section(page, "Agent");
    await page.locator("ul.agent-rows > li > button.row").filter({ has: page.getByText(name, { exact: true }) }).first().click();
    await page.getByRole("button", { name: "进入查看", exact: true }).first().click();
    const opened = chatPane(page, name);
    if (await pollFor(() => visible(opened), 10_000, 300)) return opened;
    throw new Error(`${this.ownerName}'s conversation with ${name} could not be opened`);
  }

  /** P's conversation with A's Agent (titled with the Agent's name), waited for up to `waitMs`. */
  async friendChat(friendName, waitMs = 8000, agentName = this.friendAgentName()) {
    const person = this.people.get(friendName);
    if (!person?.page) throw new Error(`${friendName} is not signed in`);
    if (!agentName) throw new Error(`${this.ownerName} has no Agent to talk with ${friendName}`);
    const pane = await openConv(person.page, agentName, waitMs);
    if (!pane) throw new Error(`${friendName} has no conversation titled ${agentName} (yet)`);
    return pane;
  }

  /**
   * S as A watches it (titled 「{X}和{P}」): from the list, else by the 查看对话 link of the latest card in A–X that is 发给 {P}.
   */
  async watchedChat(friendName, agentIndex = this.sentIndex ?? this.agentIndex) {
    const agentName = this.agentName(agentIndex);
    const title = this.watchTitle(agentName, friendName);
    const page = this.owner.page;
    const listed = await openConv(page, title, 2500);
    if (listed) return listed;
    const chat = await this.ownerChat(agentIndex);
    const card = messageList(chat).locator(".errand-card").filter({ has: page.locator(".errand-who-1", { hasText: `发给${friendName}` }) }).last();
    const link = card.getByRole("link", { name: "查看对话" });
    if (!(await visible(link))) throw new Error(`no 查看对话 for ${friendName} in ${this.ownerName}'s conversation with ${agentName}`);
    await link.click();
    const pane = chatPane(page, title);
    if (await pollFor(() => visible(pane), 10_000, 300)) return pane;
    throw new Error(`${title} did not open`);
  }

  /** Before a step: what each person has open now is the "already seen" mark of that conversation (nothing navigates). */
  async markOpenViews() {
    for (const name of this.roles.involved) {
      const person = this.people.get(name);
      if (!person?.page) continue;
      const titles = await person.page
        .evaluate(() => [...document.querySelectorAll("section.chat")].filter((s) => s.getClientRects().length > 0).map((s) => s.getAttribute("aria-label")))
        .catch(() => []);
      for (const title of titles) {
        if (!title) continue;
        const seq = await maxSeq(chatPane(person.page, title));
        this.marks.set(this.markKey(name, title), seq);
      }
    }
  }

  async setMark(person, title, chat) {
    this.marks.set(this.markKey(person, title), await maxSeq(chat));
  }
  markOf(person, title) {
    return this.marks.get(this.markKey(person, title)) ?? 0;
  }

  // ── Before the steps: a clean place, and the marks.

  /** Every open errand to a friend in A's conversations with the Agents this scenario uses is ended (A presses 结束 on its card). */
  async cleanStart() {
    const indexes = [...this.agentsUsedPlanned()];
    for (const index of indexes) {
      if (!this.agentName(index)) continue;
      let chat;
      try {
        chat = await this.ownerChat(index);
      } catch (err) {
        this.result.cleanup.push({ agent: this.agentName(index), error: errText(err) });
        continue;
      }
      for (let round = 0; round < 6; round++) {
        const cards = messageList(chat).locator(".errand-card").filter({ has: this.owner.page.locator(".errand-who-2", { hasText: "好友" }) });
        const open = cards.filter({ has: this.owner.page.getByRole("button", { name: "结束", exact: true }) });
        if ((await open.count()) === 0) break;
        const card = open.last();
        const head = await card.locator(".errand-who-1").innerText().catch(() => "");
        const opening = await card.locator(".errand-opening").first().innerText().catch(() => "");
        await card.getByRole("button", { name: "结束", exact: true }).click();
        const gone = await pollFor(async () => !(await visible(card.getByRole("button", { name: "结束", exact: true }))), 10_000, 400);
        this.result.cleanup.push({ agent: this.agentName(index), pressed: "结束", card: head, opening, ok: Boolean(gone) });
        if (!gone) break;
      }
      await this.setMark(this.ownerName, this.agentName(index), chat);
    }
    // The marks of the friends' conversations with those Agents (0 when there is none yet).
    for (const friend of this.roles.friends) {
      for (const index of indexes) {
        const agentName = this.agentName(index);
        if (!agentName) continue;
        const person = this.people.get(friend);
        const pane = person?.page ? await openConv(person.page, agentName, 2000) : null;
        this.marks.set(this.markKey(friend, agentName), pane ? await maxSeq(pane) : 0);
      }
    }
  }

  agentsUsedPlanned() {
    const set = new Set([1]);
    for (const s of this.scenario.steps ?? []) if (s.who === this.ownerName && Number.isInteger(s.agent)) set.add(s.agent);
    return set;
  }

  // ── The steps.

  async runStep(step, index) {
    const record = { n: index + 1, step: this.withSay(step), status: "done", startedAt: new Date().toISOString(), ms: 0, note: null };
    const t0 = Date.now();
    try {
      if (!step.wait_for && step.capture === undefined) await this.markOpenViews();
      if (step.capture !== undefined) {
        await this.capture(String(step.capture));
        record.note = "captured";
      } else if (step.wait_for) record.note = await this.waitFor(step.wait_for, Number(step.max_s ?? 120));
      else if (!step.who || !this.people.get(step.who)?.page) throw new Error(`unknown or signed-out person: ${step.who}`);
      else if (step.to === "own_agent") record.note = await this.ownAgentSay(step);
      else if (step.to === "question") record.note = await this.questionSay(step);
      else if (step.to === "watching") record.note = await this.watchingSay(step);
      else if (step.end === true) record.note = await this.end(step);
      else if (typeof step.reply_under_report === "string") record.note = await this.replyUnderReport(step);
      else if (A_CARDS.has(step.card)) record.note = await this.ownerCard(step);
      else if (P_CARDS.has(step.card)) record.note = await this.friendCard(step);
      else throw new Error("a step shape the format does not have");
    } catch (err) {
      record.status = "failed";
      record.error = errText(err);
      const page = this.people.get(step.who)?.page ?? this.owner?.page;
      if (page) {
        record.onScreen = await onScreen(page);
        const shot = `${this.scenario.id}-step${index + 1}-failed-${this.keyOf(step.who ?? this.ownerName)}.png`;
        await page.screenshot({ path: path.join(this.out, shot) }).then(() => (record.screenshot = shot), () => {});
      }
    }
    record.ms = Date.now() - t0;
    if (step.capture === undefined && step.wait_for === undefined) await pause(SETTLE_MS);
    this.result.steps.push(record);
    say(`  ${this.scenario.id} step ${index + 1} ${record.status}${record.error ? `: ${record.error.split("\n")[0]}` : ""} (${record.ms} ms)`);
    return record;
  }

  keyOf(name) {
    return (BY_NAME.get(name)?.key ?? "x").toLowerCase();
  }

  withSay(step) {
    const copy = { ...step };
    if (typeof copy.say === "string") copy.say = this.text(copy.say);
    if (typeof copy.reply_under_report === "string") copy.reply_under_report = this.text(copy.reply_under_report);
    return copy;
  }
  text(s) {
    return substitute(s, this.people, this.missing);
  }

  /**
   * Types `words` in the open pane and sends them (发送, else Enter). Resolves with what came of it: stored (a new stored message with the
   * words), or refused (the line under the box, a failed send) — read for up to 20 s.
   */
  async send(chat, words) {
    const page = chat.page();
    const box = composer(chat);
    if (!(await visible(box))) throw new Error("no message box in this conversation");
    if (!(await box.isEnabled().catch(() => false))) throw new Error(`the message box is disabled (${(await box.getAttribute("placeholder").catch(() => "")) ?? ""})`);
    const stored = () => messagesWith(chat, words).and(page.locator('li[data-msg^="m"]'));
    const before = await stored().count();
    await box.fill(words);
    const sendButton = chat.getByRole("button", { name: "发送", exact: true });
    if ((await visible(sendButton)) && (await sendButton.isEnabled().catch(() => false))) await sendButton.click();
    else await box.press("Enter");
    const outcome = await pollFor(async () => {
      if ((await stored().count()) > before) return { stored: true };
      const hints = (await chat.locator(".composer-hint").allInnerTexts().catch(() => [])).filter(Boolean);
      const failed = await messagesWith(chat, words).locator(".msg-foot .failed").count().catch(() => 0);
      if (failed > 0) return { stored: false, refused: `发送失败 ${(await messagesWith(chat, words).last().locator(".msg-foot").innerText().catch(() => "")).trim()}` };
      if (hints.length > 0 && (await box.inputValue({ timeout: 1000 }).catch(() => "")) === words) return { stored: false, refused: hints.join(" / "), wordsKept: true };
      const over = chat.locator(".composer .errand-foot-state");
      if (await visible(over)) return { stored: false, refused: await over.innerText(), wordsKept: true };
      return null;
    }, 20_000, 400);
    if (!outcome) throw new Error("the message was neither stored nor refused within 20 s");
    if (!outcome.stored) {
      const toast = await toastOf(page);
      return `not stored: ${outcome.refused}${outcome.wordsKept ? " (the words stayed in the box)" : ""}${toast.length ? `; toast: ${toast.join(" / ")}` : ""}`;
    }
    return "stored";
  }

  async ownAgentSay(step) {
    if (step.who !== this.ownerName) this.ownerName = step.who;
    this.agentIndex = Number.isInteger(step.agent) ? step.agent : 1;
    this.agentsUsed.add(this.agentIndex);
    const chat = await this.ownerChat();
    const title = this.agentName();
    this.lastAction = { person: step.who, title };
    return `to ${title}: ${await this.send(chat, this.text(step.say))}`;
  }

  /** P types in P's conversation with A's Agent; `chip` true: with the reply chip (put on by 回复这个问题 if it is off), false: without it. */
  async questionSay(step) {
    const agentName = this.friendAgentName();
    const chat = await this.friendChat(step.who, 30_000, agentName);
    const chip = chat.locator(".errand-reply-chip");
    const notes = [];
    if (step.chip === true && !(await visible(chip))) {
      const reply = messageList(chat).locator(".errand-question").last().getByRole("button", { name: "回复这个问题", exact: true });
      if (await visible(reply)) {
        await reply.click();
        notes.push((await pollFor(() => visible(chip), 3000, 200)) ? "chip put on by 回复这个问题" : "回复这个问题 pressed, no chip showed");
      } else notes.push("chip asked for, but neither the chip nor 回复这个问题 is offered");
    }
    // (Its × is there only where something else than the answer can be sent.)
    if (step.chip === false && (await visible(chip.getByRole("button")))) {
      await chip.getByRole("button").first().click();
      notes.push((await pollFor(async () => !(await visible(chip)), 3000, 200)) ? "chip taken off (×)" : "× pressed, the chip stayed");
    }
    notes.push(`chip ${(await visible(chip)) ? `on (${(await chip.innerText().catch(() => "")).trim()})` : "off"} at send`);
    this.lastAction = { person: step.who, title: agentName };
    const outcome = await this.send(chat, this.text(step.say));
    return `${notes.join("; ")}; ${outcome}`;
  }

  async watchingSay(step) {
    const friend = this.roles.askedBySteps[0] ?? this.roles.friends[0];
    if (!friend) throw new Error("no friend in this scenario to watch a conversation with");
    const chat = await this.watchedChat(friend);
    const title = this.watchTitle(this.agentName(this.sentIndex ?? this.agentIndex), friend);
    this.lastAction = { person: step.who, title };
    return `in ${title}: ${await this.send(chat, this.text(step.say))}`;
  }

  /** 结束: on the latest open card for a friend in A–X; when none offers it, the banner of S (as A watches it). */
  async end(step) {
    const index = this.sentIndex ?? this.agentIndex;
    const chat = await this.ownerChat(index);
    const page = chat.page();
    const button = messageList(chat).locator(".errand-card").getByRole("button", { name: "结束", exact: true }).last();
    if (await pollFor(() => visible(button), 10_000, 500)) {
      const card = messageList(chat).locator(".errand-card").filter({ has: page.getByRole("button", { name: "结束", exact: true }) }).last();
      const head = (await card.locator(".errand-who-1").innerText().catch(() => "")).trim();
      await button.click();
      const done = await pollFor(async () => !(await visible(card.getByRole("button", { name: "结束", exact: true }))), 10_000, 300);
      this.lastAction = { person: step.who, title: this.agentName(index) };
      if (!done) throw new Error("结束 was pressed on the card, and it is still offered");
      return `结束 on the card (${head}) in ${this.agentName(index)}`;
    }
    const friend = this.roles.askedBySteps[0] ?? this.roles.friends[0];
    if (!friend) throw new Error("no card offers 结束 and there is no friend's conversation to end it in");
    const watched = await this.watchedChat(friend, index);
    const banner = watched.getByTestId("errand-banner").getByRole("button", { name: "结束", exact: true });
    if (!(await pollFor(() => visible(banner), 5000, 300))) throw new Error("neither A's card nor the banner offers 结束");
    await banner.click();
    const done = await pollFor(async () => !(await visible(banner)), 10_000, 300);
    this.lastAction = { person: step.who, title: this.watchTitle(this.agentName(index), friend) };
    if (!done) throw new Error("结束 was pressed on the banner, and it is still offered");
    return "结束 on the banner";
  }

  /** A replies in A–X quoting the latest report (its 回复, reached by focus + Enter: on a touch screen it is drawn only when focused). */
  async replyUnderReport(step) {
    const chat = await this.ownerChat();
    const page = chat.page();
    const report = messageList(chat).locator("li.msg").filter({ has: page.locator(".errand-report") }).last();
    if (!(await pollFor(() => visible(report), 10_000, 500))) throw new Error("no report in A's conversation to reply under");
    const quoted = (await report.locator(".errand-report-text").innerText().catch(() => "")).trim();
    const reply = report.locator(".msg-action");
    const quoteChip = chat.locator(".reply-chip:not(.errand-reply-chip)");
    await reply.focus();
    await page.keyboard.press("Enter");
    if (!(await pollFor(() => visible(quoteChip), 3000, 200))) {
      await reply.dispatchEvent("click");
      if (!(await pollFor(() => visible(quoteChip), 3000, 200))) throw new Error("回复 on the report did not put the quote above the box");
    }
    const chipText = (await quoteChip.innerText().catch(() => "")).trim();
    this.lastAction = { person: step.who, title: this.agentName() };
    return `quoting 「${quoted.slice(0, 60)}」 (box: ${chipText.slice(0, 80)}): ${await this.send(chat, this.text(step.reply_under_report))}`;
  }

  /** A's card: 立即发送 / 撤回 on the latest held preview (the opening's, or a supplement's); wait: let the held window pass. */
  async ownerCard(step) {
    const chat = await this.ownerChat();
    const page = chat.page();
    this.lastAction = { person: step.who, title: this.agentName() };
    if (step.card === "wait") {
      const held = messageList(chat).locator(".errand-row .errand-countdown");
      if (!(await pollFor(() => visible(held.last()), 120_000, 500))) throw new Error("no held preview (countdown) appeared within 120 s");
      const card = messageList(chat).locator(".errand-card").filter({ has: page.locator(".errand-countdown") }).last();
      const passed = await pollFor(async () => (await card.locator(".errand-countdown").count()) === 0, 60_000, 500);
      if (!passed) throw new Error("the held window did not pass within 60 s");
      this.sentIndex = this.agentIndex;
      const state = (await card.locator(":scope > .errand-foot .errand-foot-state").innerText().catch(() => "")).trim();
      return `the window passed; the card reads 「${state}」`;
    }
    const button = messageList(chat).locator(".errand-row").getByRole("button", { name: step.card, exact: true }).last();
    if (!(await pollFor(() => visible(button), 120_000, 400))) throw new Error(`no ${step.card} offered on a card within 120 s`);
    const inSupplement = (await button.evaluate((b) => Boolean(b.closest(".errand-supplement"))).catch(() => false)) === true;
    await button.click();
    const gone = await pollFor(async () => !(await visible(button)), 10_000, 300);
    if (step.card === "立即发送") this.sentIndex = this.agentIndex;
    const alert = await messageList(chat).locator(".errand-card [role=alert]").allInnerTexts().catch(() => []);
    if (!gone) throw new Error(`${step.card} pressed, still offered${alert.length ? `: ${alert.join(" / ")}` : ""}`);
    return `${step.card} pressed on ${inSupplement ? "a held supplement" : "the card"}${alert.length ? `; alert: ${alert.join(" / ")}` : ""}`;
  }

  /** P's question card: 不回答 / 撤销 / 回复这个问题 on the latest question card in P's conversation with A's Agent. */
  async friendCard(step) {
    const agentName = this.friendAgentName();
    const chat = await this.friendChat(step.who, 30_000, agentName);
    const button = messageList(chat).locator(".errand-question").last().getByRole("button", { name: step.card, exact: true });
    if (!(await pollFor(() => visible(button), 30_000, 400))) throw new Error(`no ${step.card} on the question card within 30 s`);
    await button.click();
    this.lastAction = { person: step.who, title: agentName };
    const card = messageList(chat).locator(".errand-question").last();
    await pause(400);
    const state = (await card.locator(".errand-foot-state").innerText().catch(() => "")).trim();
    return `${step.card} pressed; the card reads 「${state}」`;
  }

  // ── wait_for.

  async waitFor(what, maxS) {
    const maxMs = Math.max(1, maxS) * 1000;
    if (what === "preview") {
      const chat = await this.ownerChat();
      const held = messageList(chat).locator(".errand-row .errand-countdown");
      const ok = await pollFor(() => visible(held.last()), maxMs, 500);
      if (!ok) throw new Error(`no held preview within ${maxS} s`);
      return "a held preview shows";
    }
    if (what === "report") {
      const chat = await this.ownerChat();
      const title = this.agentName();
      const mark = this.markOf(this.ownerName, title);
      const found = await pollFor(() => newRow(chat, mark, "report"), maxMs, 1000);
      if (!found) throw new Error(`no report (nor ending line) in ${title} after seq ${mark} within ${maxS} s`);
      await settle(chat);
      return `${found.kind} at seq ${found.seq}`;
    }
    if (what === "question") {
      const agentName = this.friendAgentName();
      const friends = this.roles.askedBySteps.length ? this.roles.askedBySteps : this.roles.friends;
      if (friends.length === 0) throw new Error("no friend in this scenario");
      const got = new Map();
      const end = Date.now() + maxMs;
      let firstAt = null;
      while (Date.now() < end && got.size < friends.length) {
        for (const friend of friends) {
          if (got.has(friend)) continue;
          const person = this.people.get(friend);
          const pane = person?.page ? await openConv(person.page, agentName, 1500) : null;
          if (!pane) continue;
          const found = await newRow(pane, this.markOf(friend, agentName), "question");
          if (found) got.set(friend, found);
        }
        if (got.size > 0 && firstAt === null) firstAt = Date.now();
        // (One friend having it: the others are given 5 s more, then the step goes on.)
        if (firstAt !== null && Date.now() - firstAt > 5000) break;
        if (got.size < friends.length) await pause(1000);
      }
      if (got.size === 0) throw new Error(`no question reached ${friends.join("、")} within ${maxS} s`);
      for (const friend of got.keys()) await settle(await this.friendChat(friend, 3000, agentName));
      return [...got].map(([f, r]) => `${f}: ${r.kind} at seq ${r.seq}`).join("; ") + (got.size < friends.length ? `; nothing for ${friends.filter((f) => !got.has(f)).join("、")}` : "");
    }
    if (what === "agent_reply") {
      const last = this.lastAction ?? { person: this.ownerName, title: this.agentName() };
      const person = this.people.get(last.person);
      const pane = await openConv(person.page, last.title, 5000);
      if (!pane) throw new Error(`${last.person}'s conversation ${last.title} could not be opened`);
      const mark = this.markOf(last.person, last.title);
      const found = await pollFor(() => newRow(pane, mark, "agent_reply"), maxMs, 1000);
      if (!found) throw new Error(`no reply by an Agent in ${last.title} (as ${last.person} sees it) after seq ${mark} within ${maxS} s`);
      await settle(pane);
      return `${found.kind} at seq ${found.seq} in ${last.title} (${last.person})`;
    }
    throw new Error(`wait_for "${what}" is not one of report | question | agent_reply | preview`);
  }

  // ── capture: screenshots and transcripts.

  async capture(label) {
    const safeLabel = String(label).replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "capture";
    const entry = { label, at: new Date().toISOString(), screenshots: {}, toasts: {}, transcripts: [] };
    // 1. Each involved person's current view, as it is.
    for (const name of this.roles.involved) {
      const person = this.people.get(name);
      if (!person?.page) continue;
      const file = `${this.scenario.id}-${safeLabel}-${this.keyOf(name)}.png`;
      await person.page.screenshot({ path: path.join(this.out, file) }).then(() => (entry.screenshots[name] = file), () => {});
      entry.toasts[name] = await toastOf(person.page);
    }
    // 2. The conversations, each person's.
    const owner = this.ownerName;
    const indexes = [...this.agentsUsed].filter((i) => this.agentName(i));
    const views = [];
    for (const i of indexes) views.push({ person: owner, open: () => this.ownerChat(i), what: `${owner} ↔ ${this.agentName(i)}` });
    for (const i of indexes) {
      for (const friend of this.roles.friends) {
        views.push({ person: friend, open: () => this.friendChat(friend, 2500, this.agentName(i)), what: `${friend} ↔ ${this.agentName(i)} (as ${friend} sees it)` });
        views.push({ person: owner, open: () => this.watchedChat(friend, i), what: `${this.watchTitle(this.agentName(i), friend)} (as ${owner} watches it)` });
      }
    }
    let n = 0;
    for (const view of views) {
      const person = this.people.get(view.person);
      if (!person?.page) continue;
      // Leaving a conversation where 不回答 waits in its 撤销 window sends it at once (ChatView): such a person is not moved.
      if (await declining(person.page)) {
        const open = await openTitle(person.page);
        if (!open || !view.what.startsWith(`${view.person} ↔ ${open}`)) {
          entry.transcripts.push({ person: view.person, conversation: view.what, skipped: "not opened: leaving the open conversation would send 不回答 now" });
          continue;
        }
      }
      try {
        const pane = await view.open();
        await settle(pane, 1500);
        const read = await readPane(pane);
        n += 1;
        const file = `${this.scenario.id}-${safeLabel}-${this.keyOf(view.person)}-${n}.png`;
        await person.page.screenshot({ path: path.join(this.out, file) }).catch(() => {});
        entry.transcripts.push({ person: view.person, conversation: view.what, screenshot: file, ...read });
      } catch (err) {
        entry.transcripts.push({ person: view.person, conversation: view.what, missing: errText(err) });
      }
    }
    this.result.captures.push(entry);
  }
}

/** Whether the open conversation of `page` holds a question card in its 不回答 撤销 window. */
const declining = (page) =>
  page
    .locator("section.chat .errand-question")
    .getByRole("button", { name: "撤销", exact: true })
    .first()
    .isVisible()
    .catch(() => false);
const openTitle = (page) =>
  page.evaluate(() => [...document.querySelectorAll("section.chat")].find((s) => s.getClientRects().length > 0)?.getAttribute("aria-label") ?? null).catch(() => null);

/** Waits (≤ `maxMs`) while an Agent's reply is still being written in the pane. */
async function settle(chat, maxMs = 15_000) {
  await pollFor(async () => (await messageList(chat).locator("li.streaming").count()) === 0, maxMs, 400);
}

/**
 * The first row of the pane after seq `mark` that answers `what`:
 *  report       — X's report (a message drawn as 转述) or an errand's line (how it ended: 没有回答、已结束 …);
 *  question     — a question card, or a message of an Agent (X's supplement, its next question);
 *  agent_reply  — a stored message of an Agent (its row's `from-agent`: no tag over it in A–X, a chat between two), or an errand card in A–X.
 */
function newRow(chat, mark, what) {
  return messageList(chat)
    .evaluate(
      (list, { mark, what }) => {
        const seqOf = (li) => Number(/^m(\d+)$/.exec(li.dataset.msg ?? "")?.[1] ?? 0);
        const agentMsg = (li) => li.matches("li.msg.theirs.from-agent:not(.streaming)");
        for (const li of list.querySelectorAll(":scope > li[data-msg]")) {
          const seq = seqOf(li);
          if (seq <= mark) continue;
          if (what === "report") {
            if (li.querySelector(".errand-report")) return { seq, kind: "report" };
            if (li.matches(".errand-line")) return { seq, kind: `line: ${li.innerText.trim()}` };
          } else if (what === "question") {
            if (li.querySelector(".errand-question")) return { seq, kind: "question card" };
            if (agentMsg(li)) return { seq, kind: "Agent message" };
          } else if (what === "agent_reply") {
            if (agentMsg(li)) return { seq, kind: li.querySelector(".errand-report") ? "report" : "Agent message" };
            if (li.querySelector(".errand-card")) return { seq, kind: "errand card" };
          }
        }
        return null;
      },
      { mark, what },
    )
    .catch(() => null);
}

// ── Main.

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = siteBase();
  const scenarios = JSON.parse(readFileSync(args.file, "utf8"));
  if (!Array.isArray(scenarios)) throw new Error("the scenarios file must hold a JSON array");
  mkdirSync(args.out, { recursive: true });
  const chosen = scenarios.filter((s) => !args.only || args.only.has(s.id));
  say(`${chosen.length} scenario(s) of ${scenarios.length}; width ${args.width}`);

  const browser = await chromium.launch({ headless: process.env.HEADED !== "1" });
  const people = new Map();
  const summary = { site: SITE_HOST, width: args.width, startedAt: new Date().toISOString(), people: {}, scenarios: [] };
  try {
    for (const p of PEOPLE) {
      let person;
      try {
        person = await signIn(browser, base, p, args.width);
      } catch (err) {
        person = { ...p, ready: false, why: errText(err) };
      }
      people.set(p.name, person);
      summary.people[p.name] = person.ready ? { signedIn: true, ownAgents: person.agents } : { signedIn: false, why: person.why };
      say(`${p.name}: ${person.ready ? `signed in; own Agents: ${person.agents.join("、") || "(none)"}` : `not signed in (${person.why})`}`);
    }

    for (const scenario of chosen) {
      const run = new Run({ scenario, people, out: args.out });
      const { owner, involved, neededOf } = run.roles;
      let skip = null;
      if (!owner) skip = "no step of an owner (to own_agent, card 立即发送/撤回/wait, watching, end, reply_under_report)";
      for (const name of involved) if (!skip && !people.get(name)?.ready) skip = `${name} is not signed in (${people.get(name)?.why ?? "unknown person"})`;
      for (const [name, n] of neededOf) {
        if (skip) break;
        const have = people.get(name)?.agents?.length ?? 0;
        if (have < n) skip = `${name} has ${have} own Agent(s); this scenario needs ${n}`;
      }
      if (!skip) {
        for (const [name] of neededOf) {
          const agents = people.get(name)?.agents ?? [];
          agents.forEach((a, i) => (run.result.substitutions[`{X${i === 0 ? "" : i + 1}_of_${name}}`] = a));
        }
      }
      if (skip) {
        run.result.status = "skipped";
        run.result.reason = skip;
        say(`${scenario.id} skipped: ${skip}`);
      } else {
        say(`${scenario.id} — ${scenario.title ?? ""}`);
        const t0 = Date.now();
        try {
          await run.cleanStart();
        } catch (err) {
          run.result.cleanup.push({ error: errText(err) });
        }
        for (const [i, step] of (scenario.steps ?? []).entries()) await run.runStep(step, i);
        try {
          await run.capture("end");
        } catch (err) {
          run.result.captures.push({ label: "end", error: errText(err) });
        }
        run.result.ms = Date.now() - t0;
        if (run.missing.size) run.result.unsubstituted = [...run.missing];
      }
      writeFileSync(path.join(args.out, `${scenario.id}.json`), safeJson(run.result));
      const failed = run.result.steps.filter((s) => s.status === "failed").map((s) => s.n);
      summary.scenarios.push({ id: scenario.id, title: scenario.title, status: run.result.status, reason: run.result.reason, steps: run.result.steps.length, failed: failed.length, failedSteps: failed });
      writeFileSync(path.join(args.out, "summary.json"), safeJson(summary));
    }
  } finally {
    summary.endedAt = new Date().toISOString();
    writeFileSync(path.join(args.out, "summary.json"), safeJson(summary));
    for (const person of people.values()) await person.context?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
  say(`done: ${summary.scenarios.filter((s) => s.status === "ran").length} ran, ${summary.scenarios.filter((s) => s.status === "skipped").length} skipped, ${summary.scenarios.reduce((n, s) => n + s.failed, 0)} step(s) failed`);
}

main().catch((err) => {
  console.error(errText(err));
  process.exit(1);
});
