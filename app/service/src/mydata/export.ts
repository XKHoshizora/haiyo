import { principalsOf } from "../messages/principals.ts";
import { liveSessions, type Principal } from "../session.ts";
import { catchUp } from "../sync/read.ts";
import { readChats, readFacts, type Chat, type Reading } from "./facts.ts";
import { lineOf, whisperLine, whoIs, type Line, type Names } from "./lines.ts";
import { ABOUT_PAGE, aboutPage, agentPage, agentPageOf, chatGone, chatHead, chatPage, clockOf, dayLine, FIRST_PAGE, firstPage, FOOT, lineHtml, NOTHING_SAID, plain } from "./pages.ts";

/**
 * A person's own data, file after file (docs/design/2026-12-24-my-data.md). Everything is asked for only when what came before it was
 * taken: in memory are what the person has set and one page of a chat, and between two pages no database connection is held.
 */
export interface DataFile {
  name: string;
  text: AsyncIterable<string>;
}

/** The person signed out, or their account was closed, while their data was on its way. */
class SignedOut extends Error {
  constructor() {
    super("the session of a download of one's own data ended");
  }
}

async function* one(text: string): AsyncGenerator<string> {
  yield text;
}

/** The lines of `chat`, a page at a time, as far as the person may read it at that moment; `gone`, once they may not. */
async function* linesOf(deps: Reading, me: Principal, chat: Chat, names: Names): AsyncGenerator<Line[] | "gone"> {
  let after = 0;
  for (;;) {
    if (!(await liveSessions(deps.db, [me.sessionId])).has(me.sessionId)) throw new SignedOut();
    const page = await catchUp(deps.db, me.id, new Map([[chat.id, after]]), deps.config);
    if (page.gone.length > 0) {
      yield "gone";
      return;
    }
    const people = await principalsOf(deps.db, page.messages, { id: me.id, config: deps.config });
    const named: Names = (id) => (id && people[id] ? whoIs(people[id]) : names(id));
    const last = page.messages.at(-1)?.seq ?? after;
    const more = page.more && last > after;
    // A whisper stands after the message it follows. One after this page's last message is the next page's, which is read from there.
    const whispers = (page.whispers ?? []).filter((w) => w.afterSeq >= after && (!more || w.afterSeq < last));
    const lines: Line[] = [];
    let k = 0;
    for (const m of page.messages) {
      while (k < whispers.length && whispers[k]!.afterSeq < m.seq) lines.push(whisperLine(whispers[k++]!, named));
      const line = lineOf(m, me.id, named);
      if (line !== null) lines.push(line);
    }
    while (k < whispers.length) lines.push(whisperLine(whispers[k++]!, named));
    yield lines;
    if (!more) return;
    after = last;
  }
}

const json = (value: unknown): string => JSON.stringify(value, (_, v: unknown) => (typeof v === "string" ? plain(v) : v));

export async function* myData(deps: Reading, me: Principal): AsyncGenerator<DataFile> {
  const facts = await readFacts(deps, me);
  const { chats, names } = await readChats(deps, me.id);
  const clock = clockOf(facts.timeZone);

  yield { name: FIRST_PAGE, text: one(firstPage(facts, chats, clock)) };
  yield { name: ABOUT_PAGE, text: one(aboutPage(facts, clock)) };
  for (const [i, a] of facts.agents.entries()) yield { name: agentPage(i), text: one(agentPageOf(a, clock)) };

  async function* page(chat: Chat): AsyncGenerator<string> {
    yield chatHead(chat);
    let day = "";
    let empty = true;
    for await (const lines of linesOf(deps, me, chat, names)) {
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
    yield `${json(facts).slice(0, -1)},"chats":[`;
    for (const [i, chat] of chats.entries()) {
      const { id: _, ...about } = chat;
      yield `${i === 0 ? "" : ","}\n${json({ ...about, page: chatPage(i) }).slice(0, -1)},"lines":[`;
      let first = true;
      for await (const lines of linesOf(deps, me, chat, names)) {
        if (lines === "gone") break;
        if (lines.length === 0) continue;
        yield `${first ? "" : ","}\n${lines.map(json).join(",\n")}`;
        first = false;
      }
      yield "]}";
    }
    yield "]}\n";
  }
  yield { name: "data.json", text: data() };
}
