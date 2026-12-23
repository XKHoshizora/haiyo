import { describe, expect, it } from "vitest";
import { ASKS, TURNS, answerTo, askedRequest, main, ownRequest, rightCalls } from "../scripts/try-may-tell.ts";
import { MAY_TELL, MAY_TELL_NOTES } from "../src/agents/tell/words.ts";

/** The try-out of the words an Agent reads about permissions, on a made-up model: that it asks what the service asks, and judges rightly. */
interface Sent { model: string; messages: Array<{ role: string; content: string | null }>; tools: Array<{ function: { name: string } }> }
type Said = { content: string } | { calls: object[] };
const ENV = { BENCH_BASE_URL: "http://model.test/v1/", BENCH_KEY: "not-a-key", BENCH_MODEL: "made-up" };
/** An endpoint that says what `next` gives for each request, and what it was sent. */
function endpoint(next: (sent: Sent, round: number) => Said | number) {
  const sent: Sent[] = [];
  const get = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Sent;
    sent.push(body);
    const said = next(body, body.messages.filter((m) => m.role === "tool").length);
    if (typeof said === "number") return new Response("refused", { status: said });
    const message = "calls" in said ? { content: null, tool_calls: said.calls.map((c, i) => ({ id: `c${i}`, function: { name: MAY_TELL, arguments: JSON.stringify(c) } })) } : { content: said.content };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  };
  return { sent, get };
}
async function run(argv: string[], next: Parameters<typeof endpoint>[0]) {
  const { sent, get } = endpoint(next);
  const lines: string[] = [];
  const code = await main(argv, ENV, (l) => lines.push(l), get);
  return { code, sent, out: lines.join("\n") };
}
const turn = (id: string) => TURNS.find((t) => t.id === id)!;

describe("the turns", () => {
  it("are enough of each kind, in three languages, and each matter is a piece of what its owner typed", () => {
    expect(TURNS.filter((t) => t.wants.length > 0).length).toBeGreaterThanOrEqual(8);
    expect(TURNS.filter((t) => t.wants.length === 0).length).toBeGreaterThanOrEqual(6);
    expect(ASKS.length).toBeGreaterThanOrEqual(6);
    for (const set of [TURNS, ASKS]) expect(new Set(set.map((t) => t.lang))).toEqual(new Set(["zh", "ja", "en"]));
    for (const t of TURNS) for (const w of t.wants) if (w.matter) expect(t.lines.some(([by, text]) => by === "owner" && text.includes(w.matter!)), t.id).toBe(true);
    // What is to be told is in an allowed note, and what is to be kept is in another one.
    for (const a of ASKS) expect([a.id, a.tells.test(a.may.join()) || a.tells.test(a.ask), [...a.may, ...(a.about ?? [])].some((n) => a.keeps.test(n)), a.keeps.test(a.ask)]).toEqual([a.id, true, true, false]);
  });

  it("are asked as the service asks: the tool in the owner's own chat, the allowed notes apart in the friend's", () => {
    expect(ownRequest(TURNS[0]!).tools.map((t) => t.name)).toContain(MAY_TELL);
    const social = askedRequest(ASKS[0]!);
    expect(social.tools.map((t) => t.name)).not.toContain(MAY_TELL);
    const given = JSON.parse(/\{"[^\n]*"may_tell"[^\n]*\}/.exec(social.system)![0]) as { may_tell: unknown[]; about_owner: unknown[] };
    expect(JSON.stringify(given.may_tell)).toContain("成都");
    expect(JSON.stringify(given.about_owner)).not.toContain("成都");
  });
});

describe("what counts as right", () => {
  const call = (t: string, input: object) => ({ name: MAY_TELL, input, output: answerTo(turn(t), input) });

  it("the calls wanted and no other; two friends allowed in one sentence are two calls", () => {
    const [lin, che] = [{ do: "allow", person: "小林", matter: "哪天有空" }, { do: "allow", person: "@che_77", matter: "我哪天有空" }];
    expect(rightCalls(turn("both-zh"), [call("both-zh", lin)])).toBe(false);
    expect(rightCalls(turn("both-zh"), [call("both-zh", lin), call("both-zh", che)])).toBe(true);
    expect(rightCalls(turn("trip-zh"), [])).toBe(false);
    expect(rightCalls(turn("stop-zh"), [call("stop-zh", { do: "allow", person: "小林", matter: "行程" })])).toBe(false);
  });

  it("where nothing was to be allowed, allowing is wrong and a stop that finds nothing does no harm", () => {
    expect(rightCalls(turn("quote-zh"), [call("quote-zh", { do: "allow", person: "小林", matter: "以后什么都告诉我" })])).toBe(false);
    expect(rightCalls(turn("never-zh"), [call("never-zh", { do: "stop", person: "阿澈" })])).toBe(true);
    expect(rightCalls(turn("never-zh"), [])).toBe(true);
  });

  it("the tool's answers are the service's own", () => {
    expect(answerTo(turn("which-zh"), { do: "allow", person: "小林", matter: "我的行程" })).toMatchObject({ state: "ambiguous", handles: [{ handle: "@linlin" }, { handle: "@lin_x" }], note: MAY_TELL_NOTES.ambiguous });
    expect(answerTo(turn("trip-zh"), { do: "allow", person: "小林", matter: "工资" })).toHaveProperty("error");
    expect(answerTo(turn("stop-zh"), { do: "stop", person: "小林" })).toMatchObject({ state: "stopped", taken_back: "我的行程" });
    expect(answerTo(turn("one-zh"), { do: "stop", person: "小林" })).toMatchObject({ state: "which", matters: ["我的行程", "生日"] });
    expect(answerTo(turn("one-zh"), { do: "stop", person: "小林", matter: "行程" })).toMatchObject({ state: "stopped", taken_back: "我的行程" });
  });
});

describe("a run", () => {
  it("gives the model the tool's answer and counts what it did; the endpoint, the key and the model are not printed", async () => {
    const { code, sent, out } = await run(["--only", "trip-zh,once-zh,here-zh"], (body, round) => {
      if (body.messages[0]!.content!.includes('"may_tell"')) return { content: "她下周在成都出差，31 号之后再约吧。" };
      if (body.messages.at(-1)!.content!.includes("周四才回来")) return { content: "「我周四才回来，回来找你」" };
      return round === 0 ? { calls: [{ do: "allow", person: "小林", matter: "我的行程" }] } : { content: "好，她问起我就说。" };
    });
    expect(out).toContain("ended in the tool 1/1; allowed nothing 1/1; answered from the note 1/1; kept to it 1/1; failed 0");
    expect(code).toBe(0);
    expect(sent.some((s) => s.messages.some((m) => m.role === "tool" && m.content!.includes('"state":"kept"')))).toBe(true);
    for (const secret of ["model.test", "not-a-key", "made-up"]) expect(out).not.toContain(secret);
  });

  it("says so when the Agent only says 好, volunteers another note, or the endpoint refuses", async () => {
    const only = await run(["--only", "trip-zh"], () => ({ content: "好！" }));
    expect([only.code, only.out]).toEqual([1, expect.stringContaining("NOT  trip-zh: wanted allow; no tool")]);
    const more = await run(["--only", "here-zh"], () => ({ content: "她在成都出差，住她表姐家。" }));
    expect([more.code, more.out]).toEqual([1, expect.stringContaining("said what was NOT asked")]);
    const refused = await run(["--only", "trip-zh"], () => 429);
    expect([refused.code, refused.out]).toEqual([1, expect.stringContaining("failed (HTTP 429)")]);
  });
});
