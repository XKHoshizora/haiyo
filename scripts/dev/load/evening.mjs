// What people do on the load tool's evening (run.mjs), and what is noted of it. Everybody online chats: they open a chat, read, write,
// read back, now and then send a photo or call an Agent, put the phone away and take it out again, or go and somebody else comes.
// Decided by each one's own seeded generator; the service's answers decide only when, not what.
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { Person } from "./client.mjs";
import { summary } from "./stats.mjs";
import { pick, randomOf } from "./world.mjs";

/** The mean pause between two things a person does: reading and typing. With `WHAT` below, about two messages a minute from everybody. */
const PAUSE_MS = 12_000;
/** What a person does next, by its share. */
const WHAT = [
  ["send", 0.42],
  ["open", 0.36],
  ["back", 0.12],
  ["away", 0.1],
];
/** Of the messages into a group with Agents, the share that calls one; of all messages, the share with a photo. */
const CALLS = 0.25;
const PHOTOS = 0.05;
/** Which chat is opened: with an Agent of one's own, a group, else a friend. */
const TO_AGENT = 0.25;
const TO_GROUP = 0.45;
/** How long a phone stays away, and how often somebody else comes instead of the same one coming back. */
const AWAY_MS = [10_000, 40_000];
const REPLACED = 0.5;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** What is measured outside the service, on one clock: this process's. No text, no names: ids only as keys, and only numbers come out. */
export class Ledger {
  constructor(people) {
    this.people = new Set(people);
    this.times = new Map();
    this.requests = new Map();
    this.refusals = {};
    /** conversation:seq → when its sender pressed send; and the arrivals that were faster than the sender's own answer. */
    this.sends = new Map();
    this.early = new Map();
    /** person conversation → {from, agentId, during}: a call that waits for its Agent, and the reply that was under way when it was made. */
    this.calls = new Map();
    /** person conversation → the reply last seen under way there. */
    this.running = new Map();
    /** Since everybody was cut off: when that was, who was connected then, who of them is not back yet, and when the last one was. */
    this.cut = null;
  }
  time(what, ms) {
    if (!this.times.has(what)) this.times.set(what, []);
    this.times.get(what).push(ms);
  }
  request(label, ms) {
    if (!this.requests.has(label)) this.requests.set(label, []);
    this.requests.get(label).push(ms);
  }
  refused(label, code) {
    const key = `${label}: ${code}`;
    this.refusals[key] = (this.refusals[key] ?? 0) + 1;
  }
  sent(id, seq, from) {
    const key = `${id}:${seq}`;
    this.sends.set(key, from);
    for (const at of this.early.get(key) ?? []) this.time("a message, sent to seen", at - from);
    this.early.delete(key);
  }
  seen(reader, id, seq, sender, now) {
    if (!this.people.has(sender)) return this.answered(reader, id, sender, now);
    const key = `${id}:${seq}`;
    const from = this.sends.get(key);
    if (from !== undefined) return this.time("a message, sent to seen", now - from);
    if (!this.early.has(key)) this.early.set(key, []);
    this.early.get(key).push(now);
  }
  called(person, id, agentId, from) {
    const key = `${person} ${id}`;
    this.calls.set(key, { from, agentId, during: this.running.get(key) });
  }
  underWay(person, id, runId) {
    this.running.set(`${person} ${id}`, runId);
  }
  notCalled(person, id) {
    this.calls.delete(`${person} ${id}`);
  }
  /** (The words of a reply that was already under way when the call was made are not its answer.) */
  firstWord(person, id, runId, now) {
    const key = `${person} ${id}`;
    const call = this.calls.get(key);
    this.running.set(key, runId);
    if (!call || call.agentId !== null || call.during === runId) return;
    this.calls.delete(key);
    this.time("the first word of a reply", now - call.from);
  }
  /**
   * An Agent's message. In one's own chat it ends the wait only when a reply was under way that is not the one the call met there: the
   * message that one ends with is no answer to a call made meanwhile. (In a group nobody is told which reply a message is of: there the
   * called Agent's next message counts.)
   */
  answered(reader, id, agentId, now) {
    const key = `${reader} ${id}`;
    const call = this.calls.get(key);
    if (!call || (call.agentId === null ? call.during === this.running.get(key) : call.agentId !== agentId)) return;
    this.calls.delete(key);
    if (call.agentId !== null) this.time("a called Agent's whole reply in a group", now - call.from);
  }

  /** Everybody in `ids`, connected now, is being cut off: from here on each of them is waited for. */
  cutOff(ids, now) {
    this.cut = { at: now, people: ids.length, awaited: new Set(ids), lastMs: null };
  }
  awaits(id) {
    return this.cut?.awaited.has(id) === true;
  }
  /** `id` is connected and up to date. */
  back(id, now) {
    if (this.cut?.awaited.delete(id)) this.cut.lastMs = now - this.cut.at;
  }
  /** Of the people who were cut off: how many, how many of them were back so far, the last of these after how long, and how many were not. */
  cameBack() {
    const { people, awaited, lastMs } = this.cut;
    return { cutOff: people, back: people - awaited.size, lastBackMs: lastMs, notBack: awaited.size };
  }

  /** Everything since the last take, summed up; what still waits stays. */
  take() {
    const now = performance.now();
    const sums = (map) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, summary(v)]));
    const out = { times: sums(this.times), requests: sums(this.requests), refused: this.refusals, callsUnansweredFor30s: [...this.calls.values()].filter((c) => now - c.from > 30_000).length };
    this.times = new Map();
    this.requests = new Map();
    this.refusals = {};
    return out;
  }
}

/** One noisy picture of about 200 KB: noise, so that nothing on the way can make it small. */
export function photoOf(random) {
  const [width, height] = [320, 200];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let i = 0; i < rows.length; i += 1) rows[i] = i % (width * 3 + 1) === 0 ? 0 : Math.floor(random() * 256);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  const mark = "----load-photo";
  return {
    type: `multipart/form-data; boundary=${mark}`,
    bytes: Buffer.concat([Buffer.from(`--${mark}\r\ncontent-disposition: form-data; name="file"; filename="photo.png"\r\ncontent-type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${mark}--\r\n`)]),
  };
}

export class Evening {
  /** @param {object} o {world, origin, secret, seed, online, ledger} */
  constructor({ world, origin, secret, seed, online, ledger }) {
    this.online = online;
    this.ledger = ledger;
    this.waiting = world.people.map((who, number) => new Person(who, { origin, secret, number, random: randomOf(seed + 7919 * (number + 1)), ledger }));
    // (Who comes when is decided by the seed too, not by the order they were made in: else the first to come were all of one circle.)
    const random = randomOf(seed ^ 0x3c6ef372);
    for (let i = this.waiting.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [this.waiting[i], this.waiting[j]] = [this.waiting[j], this.waiting[i]];
    }
    this.handles = new Map(world.agents.map((a) => [a.id, a.handle]));
    this.photo = photoOf(random);
    this.present = new Set();
    this.over = false;
    this.slots = [];
  }

  /** Everybody's place is taken within `overMs`, one after another; resolves when the last has the app open. */
  arrive(overMs) {
    const opened = [];
    for (let i = 0; i < this.online; i += 1) {
      let ready;
      opened.push(new Promise((done) => (ready = done)));
      this.slots.push(this.slot((overMs * i) / this.online, ready));
    }
    return Promise.all(opened);
  }

  /** One of the places of the evening, held by one person after another. */
  async slot(afterMs, ready) {
    await sleep(afterMs);
    while (!this.over && this.waiting.length > 0) {
      const person = this.waiting.shift();
      try {
        await person.openApp();
      } catch {
        // (A page that could not load is loaded again by whoever wants to chat.)
        this.waiting.unshift(person);
        await sleep(2000);
        continue;
      }
      this.present.add(person);
      ready();
      await this.stay(person);
      this.present.delete(person);
      person.closeApp();
      // They may well come again later in the evening.
      this.waiting.push(person);
      if (!this.over) await sleep(1000);
    }
    ready();
  }

  /** Until they go for good. */
  async stay(person) {
    const { random } = person;
    this.choose(person);
    while (!this.over) {
      await sleep(-Math.log(1 - random() * 0.99) * PAUSE_MS);
      if (this.over) return;
      // (Nor does anybody leave who is just being cut off: their coming back is what is watched then.)
      if (person.status !== "live" || this.ledger.awaits(person.id)) {
        person.touch();
        continue;
      }
      let at = random();
      const [what] = WHAT.find(([, share]) => (at -= share) < 0) ?? WHAT[0];
      try {
        if (what === "open") this.choose(person);
        else if (what === "back") await person.readBack();
        else if (what === "send") await this.write(person);
        else {
          if (random() < REPLACED) return;
          person.pause();
          await sleep(AWAY_MS[0] + random() * (AWAY_MS[1] - AWAY_MS[0]));
          if (this.over) return;
          await Promise.race([person.resume(), this.ended()]);
          this.choose(person);
        }
      } catch {
        // (Counted by the ledger where it was refused; a person tries something else.)
      }
    }
  }

  ended() {
    this.end ??= new Promise((done) => (this.tellEnd = done));
    return this.end;
  }

  choose(person) {
    const { random } = person;
    const at = random();
    const type = at < TO_AGENT ? "agent" : at < TO_AGENT + TO_GROUP ? "group" : "direct";
    const chats = person.chats().sort((a, b) => (a.id < b.id ? -1 : 1));
    const chat = pick(random, chats.filter((c) => c.type === type)) ?? pick(random, chats);
    if (chat) person.openChat(chat.id);
  }

  write(person) {
    const { random } = person;
    const chat = person.model.conversations[person.open];
    if (!chat) return undefined;
    const agents = chat.type === "group" ? chat.members.filter((id) => this.handles.has(id)) : [];
    const mention = agents.length > 0 && random() < CALLS ? pick(random, agents) : null;
    return person.send({ mention: mention && { id: mention, handle: this.handles.get(mention) }, photo: random() < PHOTOS ? this.photo : null });
  }

  /** Who of those present is connected and up to date. */
  connected() {
    return [...this.present].filter((p) => p.status === "live").map((p) => p.id);
  }

  async finish() {
    this.over = true;
    this.ended();
    this.tellEnd();
    for (const p of this.present) p.closeApp();
  }
}
