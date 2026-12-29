import { bigrams, overlap } from "../../memory/sort.ts";
import { entryText, type ContextEntry } from "../runtime/context.ts";

/**
 * In a group of Agents, what several of them have said is not put before the next one again and again. A model writes on in the manner of
 * what it reads: a reminder that stood under five answers comes out under the sixth, for days, whatever its instructions say about it (seen
 * on acceptance 2026-12-23; docs/acceptance/agent-friends/group-old-matter.md). So a sentence that already stood under `SAID_BEFORE` earlier
 * lines of Agents is left out of the later ones. It stands where it was said first, as old as it is.
 *
 * Only what a model reads: the chat itself, the summary and what people see are as they were written. A person's words are never touched. A
 * line that says nothing else is left whole (an Agent that only agreed did speak), and so is a text that is being worked on — a draft, a
 * list, a table, code — which comes back with a few words changed and is of no use in pieces.
 */

/** Under how many earlier lines a sentence must have stood. */
const SAID_BEFORE = 2;
/** More such sentences than these in one line: a text being worked on, not a reminder under an answer. */
const A_REMINDER = 3;
/** The shortest sentence looked at (letters and digits): below it, 「你呢？」 and 「我也觉得」 are how people talk. */
const LONG_ENOUGH = 10;
/** How much of its letter pairs two sentences share when they say the same (Dice, 0 to 1). */
const SAME_FROM = 0.6;

/** A text's sentences with what stands between them, so that joining them gives the text again. */
const sentences = (text: string): string[] =>
  text.match(/[^\n。！？!?]*?(?:[。！？!?]+["”’」』）)]*|(?<=\p{L})\.(?=\s)|\n+|$)/gu)?.filter((s) => s !== "") ?? [];

const lettersOf = (s: string): number => (s.match(/[\p{L}\p{N}]/gu) ?? []).length;

/** A line of a list, a table, a quote or a heading. */
const IN_A_FORM = /^\s*(?:[-*+•|>#]|\d+[.、)）])/u;

/** The lines' texts, oldest first, each without the sentences several Agents' lines among them said before. */
export function saidOnce(lines: ReadonlyArray<{ agent: boolean; text: string }>): string[] {
  const said: Array<Array<Set<string>>> = [];
  return lines.map(({ agent, text }) => {
    if (!agent) return text;
    const mine: Array<Set<string>> = [];
    let again = 0;
    const kept = sentences(text).filter((s) => {
      if (lettersOf(s) < LONG_ENOUGH || IN_A_FORM.test(s)) return true;
      const pairs = bigrams(s);
      mine.push(pairs);
      if (said.filter((line) => line.some((before) => overlap(before, pairs) >= SAME_FROM)).length < SAID_BEFORE) return true;
      again++;
      return false;
    });
    said.push(mine);
    const rest = kept.join("").trim();
    return again === 0 || again > A_REMINDER || text.includes("```") || lettersOf(rest) === 0 ? text : rest;
  });
}

/**
 * The other Agents who have spoken since the line of a person's before the one being answered (seq `answered`), each once, by the names the
 * messages' labels show. `lines`: what the reply is shown, oldest first; `as` null: nobody else's (its own line, a fact of the system's).
 */
export function spokenSince(lines: ReadonlyArray<{ seq: number; agent: boolean; as: string | null }>, answered: number): string[] {
  const at = lines.findIndex((l) => l.seq === answered);
  const from = lines.slice(0, Math.max(at, 0)).findLastIndex((l) => !l.agent);
  return at < 0 ? [] : [...new Set(lines.slice(from + 1).flatMap((l) => (l.agent && l.as !== null ? [l.as] : [])))];
}

/**
 * A question that waits for this Agent though the last word in the room is its own: whose it is (`as`: by the name the label shows) and what it
 * says, quoted as a message is. The system's own voice and nobody's message (`created`), and the turn to answer: what the Agent said stays before it.
 * `forwarded`: it passed on what somebody else said (`said`: messages/forwarded.ts `forwardedNote`).
 */
export const stillOwed = (as: string, said: string, forwarded = false): ContextEntry => ({
  role: "user", attachments: [], created: true,
  text: entryText(forwarded ? `（系统：上面引用的是${as}之前转发来的，你还没有回应。现在回应他转发来的内容。）` : `（系统：上面引用的是${as}之前说的话，你还没有回应。现在回应这句话。）`, said),
  ...(forwarded ? { others: true as const } : {}),
});

/** How many voices the line a turn answers asked for (`GroupCause`): one from each of them, a talk among them, or one answer. */
export const wantsOf = (cause: { each?: true; discuss?: true }): "one" | "each" | "talk" => (cause.each ? "each" : cause.discuss ? "talk" : "one");

/**
 * The last thing a reply that answers one line of a group reads when other Agents (`names`: `spokenSince`) have just spoken: everybody has
 * read them. Without it an Agent gives the advice it has just read once more in words of its own, which no comparing of words finds
 * (measured: scripts/try-echo.mjs). The system's own voice and nobody's message (`created`). Said here and not in the system text, where
 * the same words did next to nothing. None when nobody else has spoken.
 *
 * `alone`: what the line answered is when it has no words (`sentAlone`). It is no 「这句话」: told to answer that, a model went back to the last
 * thing that was said, and of a file sent after an answer about something else it said nothing (Haiku 5.5, 29 of 50; so worded, 0 of 20).
 *
 * `wants`: what the line asked for (`wantsOf`). Told in a discussion to say only what is different and to be brief when nothing is, the later
 * ones said just that: 「我没有不同的看法」. Told to give a view of its own where each was to vote with one word, an Agent explained its vote
 * instead (both measured: scripts/try-echo.mjs --half discuss, --half form).
 *
 * `closes` is the same words for a model that has a place for the system's own (models/gateway.ts `asSystem`).
 */
export function yourTurn(names: readonly string[], alone: "" | "图片" | "文件" | "那段转发" = "", wants: ReturnType<typeof wantsOf> = "one"): ContextEntry[] {
  if (names.length === 0) return [];
  const said = names.join("、");
  const words = alone ? `轮到你说了，只说刚发来的${alone}。大家都看到了${said}刚说的，不用再说一遍。`
    : wants === "each" ? `轮到你说了，只回答眼前这句话。它要你们每位都给一份，${said}已经给了：只给你自己的那一份，照它要的样子答，别的不用说。选得一样没关系，说出来的理由得是你自己的。`
    : wants === "talk" ? `轮到你说了，只说眼前这件事。这是想听你们几位都说说，大家都看到了${said}刚说的，不用再说一遍。规定了怎么答的，照着答就行；没规定的，别只说同意，说你自己想到的，或者哪一句你不赞成、为什么。`
    : `轮到你说了，只回答眼前这句话。大家都看到了${said}刚说的：要是这句话没让你再说一遍，就只说不一样的，没有不一样的就一句话带过。`;
  return [{ role: "user", attachments: [], created: true, closes: words, text: `（系统：${words}）` }];
}

/**
 * What stands right before the message a reply in an ordinary group is for (agents/context.ts `beforeIt`), when others wrote before it since the
 * Agent last spoke: a provider is given all of that as one turn, and a model took up what was in it as well: asked how to save dry bread, it
 * answered and went on to a wake-up call of three days ago, or set it. The service says which message it is, and that is all it knows: what else
 * belongs to the same request (one sent in several, a line of somebody else's in between, what was forwarded for it) is the model's to judge. Said of
 * all that stands above without that, or placed by rules where a request may have begun, it made part of the request background.
 * Measured on made-up talks used once (2026-12-30, 30 answers each, right without and with it): Haiku 5.5 22 and 26, Luna 5.6 27 and 30; on
 * talks that point back to what was said earlier, the same with it as without. In the system text, or after the message, such words did little.
 */
export const ONLY_THIS = "这次要接的是下面这一条。它可能接着同一个人刚发的几条，那就一起看；上面别的事都不用管。";
/** ... and before one that only calls the Agent, with no word of what for: told the other, a model answered 「在呢，怎么啦？」. */
export const ONLY_CALLED = "下面这一条只叫了你，没说是什么事：多半是要你接刚刚发的那几条，看它们在说什么。再往上的旧事都不用管。";

/** What a message without a word of its own brought: a forward, pictures, or files of any other kind among them. "" when it has words. */
export const sentAlone = (said: string, files: ReadonlyArray<{ image: boolean }>, forwarded = false): "" | "图片" | "文件" | "那段转发" =>
  forwarded ? "那段转发" : said.trim() !== "" || files.length === 0 ? "" : files.every((f) => f.image) ? "图片" : "文件";
