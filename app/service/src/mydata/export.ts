import type { FastifyInstance } from "fastify";
import { transcriptLine, type Stamp } from "../messages/forwarded.ts";
import type { WireMessage } from "../messages/model.ts";
import { mentionedIn, readPrincipals, type SyncPrincipal } from "../messages/principals.ts";
import { recordLinesOf } from "../messages/read.ts";
import { liveSessions, type Principal } from "../session.ts";
import { catchUp } from "../sync/read.ts";
import type { WhisperPlace } from "../whispers/store.ts";
import { nextWhispers } from "../whispers/wire.ts";
import { readChats, readFacts, type Chat } from "./facts.ts";
import { errandFor, hitsOf, lineOf, whisperLine, whoIs, type Line, type Names } from "./lines.ts";
import { ABOUT_PAGE, aboutPage, agentPage, agentPageOf, chatGone, chatHead, chatPage, clockOf, dayLine, FIRST_PAGE, firstPage, FOOT, lineHtml, NOTHING_SAID, plain } from "./pages.ts";

/**
 * A person's own data, file after file (docs/design/2026-12-24-my-data.md). Everything is asked for only when what came before it was
 * taken: in memory are what the person has set and one page of a chat, and between two pages no database connection is held.
 */
interface DataFile {
  name: string;
  text: AsyncIterable<string>;
}

/** The person signed out, or their account was closed, while their data was on its way. */
class SignedOut extends Error {
  constructor() {
    super("the session of a download of one's own data ended");
  }
}

type Deps = FastifyInstance["deps"];

/** Asked before every file, before every page of a chat, and once more before the end. */
async function stillSignedIn({ db }: Deps, me: Principal): Promise<void> {
  if (!(await liveSessions(db, [me.sessionId])).has(me.sessionId)) throw new SignedOut();
}

/** How many whispers are read, and stand in memory, at a time. */
const WHISPERS_AT_ONCE = 100;

/** Whom `m` names: who the app is told of with it, and whoever its words and those it quotes mention, who may have said nothing yet. */
const namedIn = (m: WireMessage): string[] => [...mentionedIn(m), ...[...(m.mentions ?? []), ...((m.replyTo?.visible && m.replyTo.mentions) || [])].map((x) => x.id)];

/** The lines of `chat`, a page at a time, as far as the person may read it at that moment; `gone`, once they may not. */
async function* linesOf(deps: Deps, me: Principal, chat: Chat, names: Names, stamp: Stamp): AsyncGenerator<Line[] | "gone"> {
  // (A poll with everybody who voted, as the app opens it: messages/routes.ts, `?voters=all`.)
  const config = { ...deps.config, fullVoters: true };
  const people = new Map<string, SyncPrincipal>();
  const named: Names = (id) => (id && people.has(id) ? whoIs(people.get(id)!) : names(id));
  const meet = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    for (const p of await readPrincipals(deps.db, new Set(ids), { id: me.id, config })) people.set(p.id, p);
  };
  const asked = new Map<string, string>();
  const records = new Map<number, string>();
  const at = { ...chat.place, asked, records };
  let after = 0;
  let behind: WhisperPlace | null = null;
  for (;;) {
    await stillSignedIn(deps, me);
    const page = await catchUp(deps.db, me.id, new Map([[chat.id, after]]), config);
    if (page.gone.length > 0) {
      yield "gone";
      return;
    }
    await meet(page.messages.flatMap(namedIn));
    for (const m of page.messages) {
      const errand = errandFor(m, named);
      if (errand) asked.set(...errand);
    }
    records.clear();
    for (const m of page.messages) {
      const said = m.kind === "forward" ? await recordLinesOf(deps.db, me.id, chat.id, m.seq) : null;
      if (said) records.set(m.seq, said.flatMap((l) => transcriptLine(l, stamp)).join("\n"));
    }
    const last = page.readTo?.get(chat.id) ?? after;
    const more = page.more && last > after;
    let lines: Line[] = [];
    let k = 0;
    const upTo = (seq: number): void => {
      for (; k < page.messages.length && page.messages[k]!.seq <= seq; k++) {
        const line = lineOf(page.messages[k]!, me.id, named, at);
        if (line !== null) lines.push(line);
      }
    };
    // A whisper stands after the message it follows. One after this page's last message is the next page's, which goes on behind the last read.
    for (;;) {
      await stillSignedIn(deps, me);
      const found: Awaited<ReturnType<typeof nextWhispers>> = await nextWhispers(deps.db, me.id, chat.id, { behind, before: more ? last : null, limit: WHISPERS_AT_ONCE }, config.whispers);
      await meet(found.whispers.flatMap((w) => hitsOf(w).flatMap((h) => h.mentions.map((x) => x.id))));
      for (const w of found.whispers) {
        upTo(w.afterSeq);
        lines.push(whisperLine(w, named));
      }
      behind = found.last ?? behind;
      if (found.whispers.length < WHISPERS_AT_ONCE) break;
      yield lines;
      lines = [];
    }
    upTo(Infinity);
    yield lines;
    if (!more) return;
    after = last;
  }
}

const json = (value: unknown): string => JSON.stringify(value, (_, v: unknown) => (typeof v === "string" ? plain(v) : v));

export async function* myData(deps: Deps, me: Principal): AsyncGenerator<DataFile> {
  async function* one(text: string): AsyncGenerator<string> {
    await stillSignedIn(deps, me);
    yield text;
  }
  const facts = await readFacts(deps, me);
  const { chats, names } = await readChats(deps, me.id);
  const clock = clockOf(facts.timeZone);
  const stamp: Stamp = (at) => clock.moment(at.toISOString());

  yield { name: FIRST_PAGE, text: one(firstPage(facts, chats, clock)) };
  yield { name: ABOUT_PAGE, text: one(aboutPage(facts, clock)) };
  for (const [i, a] of facts.agents.entries()) yield { name: agentPage(i), text: one(agentPageOf(a, clock)) };

  async function* page(chat: Chat): AsyncGenerator<string> {
    yield chatHead(chat);
    let day = "";
    let empty = true;
    for await (const lines of linesOf(deps, me, chat, names, stamp)) {
      if (lines === "gone") {
        empty = false;
        yield chatGone;
        break;
      }
      let out = "";
      for (const l of lines) {
        const its = clock.day(l.at);
        if (its !== day) out += dayLine((day = its));
        out += lineHtml(l, clock);
      }
      if (out !== "") empty = false;
      yield out;
    }
    yield `${empty ? NOTHING_SAID : ""}${FOOT}`;
  }
  for (const [i, chat] of chats.entries()) yield { name: chatPage(i), text: page(chat) };

  // The same once more for a program. A zip holds one file after another: it cannot grow beside the pages, and it is too large to be kept
  // meanwhile, so the chats are read a second time.
  async function* data(): AsyncGenerator<string> {
    await stillSignedIn(deps, me);
    yield `${json(facts).slice(0, -1)},"chats":[`;
    for (const [i, chat] of chats.entries()) {
      const { title, kind, members, made, last } = chat;
      yield `${i === 0 ? "" : ","}\n${json({ title, kind, members, made, last, page: chatPage(i) }).slice(0, -1)},"lines":[`;
      let first = true;
      let gone = false;
      for await (const lines of linesOf(deps, me, chat, names, stamp)) {
        if (lines === "gone") {
          gone = true;
          break;
        }
        if (lines.length === 0) continue;
        yield `${first ? "" : ","}\n${lines.map(json).join(",\n")}`;
        first = false;
      }
      yield gone ? '],"gone":true}' : "]}";
    }
    await stillSignedIn(deps, me);
    yield "]}\n";
  }
  yield { name: "data.json", text: data() };
}
