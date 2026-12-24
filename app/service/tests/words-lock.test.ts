import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, loadWordsConfig } from "../src/config.ts";
import { AppError } from "../src/errors.ts";
import {
  admit, bodyIsOpen, MARK, onUnopened, openText, openValue, parseTextKeys, readmitBody, readmitText, seal, sealBody, sealPiece, UNOPENED, UNOPENED_MARK, useTextKeys,
} from "../src/words/lock.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/** The lock by itself (src/words/lock.ts): nothing here touches the database. `stored`: what a value is once the client has let it in. */
const stored = (sealed: string): string => admit(sealed);
const storedBody = (body: unknown): unknown => JSON.parse(admit(JSON.stringify(sealBody(body))));
const keyOf = (fill: string): string => Buffer.alloc(32, fill).toString("base64");

afterEach(() => {
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  onUnopened(null);
});

it("locks words and opens them again, never twice to the same letters, and leaves what is empty or absent as it is", () => {
  for (const text of ["你好", "a", " a ", "line\nline \"quoted\" \\ back", "🙂".repeat(5000)]) {
    const at = stored(seal(text));
    expect(at).toMatch(/^\uFDD0t1\.[A-Za-z0-9_-]{39,}\uFDD1$/);
    if (text.length > 3) expect(at).not.toContain(text);
    expect(openText(at)).toBe(text);
  }
  expect(stored(seal("same"))).not.toBe(stored(seal("same")));
  expect([seal(""), seal(null), sealPiece(null), sealPiece(undefined)]).toEqual(["", null, null, undefined]);
});

it("opens every token of a string where it stands, and what comes out of one is nobody's token", () => {
  const a = stored(seal("前面"));
  const b = stored(seal("后面"));
  expect(openText(`${a}\n---\n${b}!`)).toBe("前面\n---\n后面!");
  // Somebody writes a token they saw: the mark goes, whether or not the text is then locked.
  const pasted = stored(seal(a));
  expect(openText(pasted)).toBe(a.replaceAll(MARK, ""));
  expect(openText(openText(pasted))).not.toContain("前面");
});

it("locks every string of a body but those under a listed key: shape, numbers and flags stay, and three keys are one piece", () => {
  const body = {
    text: "正文",
    event: "memory_changed",
    agentIds: ["a1", "a2"],
    count: 3,
    pending: false,
    nothing: null,
    empty: "",
    lines: ["一", "二"],
    attachment: { id: "f1", name: "名单.xlsx", size: 12, inline: false, mime: "text/plain", preview: { columns: ["姓名"], rows: [["某人"]] } },
    aKeyNobodyThoughtOf: { deep: ["还有这句"] },
    toolCalls: [{ name: "search", input: { q: "找什么" } }],
    queries: ["找什么"],
    material: true,
  };
  const at = storedBody(body) as Record<string, any>;
  expect(at).toMatchObject({ event: "memory_changed", agentIds: ["a1", "a2"], count: 3, pending: false, nothing: null, empty: "", attachment: { id: "f1", size: 12, inline: false, mime: "text/plain" } });
  expect(at.lines).toHaveLength(2);
  expect(at.attachment.preview.rows[0]).toHaveLength(1);
  for (const k of ["toolCalls", "queries", "material"]) expect(at[k]).toMatch(/^\uFDD0j1\./);
  for (const word of ["正文", "一", "名单", "姓名", "某人", "还有这句", "找什么", "search"]) expect(JSON.stringify(at)).not.toContain(word);
  expect(openValue(at, true)).toEqual(body);
  // In a text (`body ->> 'toolCalls'`) a piece is its JSON text.
  expect(openText(at.queries)).toBe('["找什么"]');
});

it("a tap's body and a removed one hold nothing to lock", () => {
  for (const body of [{ card: 7, option: 2 }, { removed: true }, { erased: true }]) {
    expect(storedBody(body)).toEqual(body);
    expect(bodyIsOpen(body)).toBe(false);
  }
});

it("a date in a body is locked as the text JSON would have made of it, and stays readable under a listed key", () => {
  const when = new Date("2026-12-23T10:00:00.000Z");
  const at = storedBody({ at: when, setAt: when }) as { at: string; setAt: string };
  expect(at.at).toBe("2026-12-23T10:00:00.000Z");
  expect(at.setAt).toMatch(/^\uFDD0t1\./);
  expect(openValue(at, true)).toEqual({ at: "2026-12-23T10:00:00.000Z", setAt: "2026-12-23T10:00:00.000Z" });
});

it("only what this process locked keeps its mark on the way in; a token from anywhere else, whole or half, loses it", () => {
  const at = stored(seal("不给看"));
  expect(admit(at)).toBe(at.replaceAll(MARK, ""));
  expect(admit(`你好${at.slice(0, 20)}`)).not.toContain(MARK);
  expect(admit(MARK + MARK + "x")).toBe("x");
  // Beside words that are locked properly, a pasted one still loses its own.
  expect(admit(`${seal("好")}${at}`).split(MARK)).toHaveLength(2);
});

it("sealed twice is sealed once, and a text or a body that is partly locked is locked for the rest", () => {
  expect(openText(stored(seal(seal("一次"))))).toBe("一次");
  const half = readmitText(`${stored(seal("锁好的"))}，后来加的`);
  expect(bodyIsOpen(stored(half))).toBe(true);
  const all = stored(seal(half));
  expect(bodyIsOpen(all)).toBe(false);
  expect(openText(all)).toBe("锁好的，后来加的");

  const old = { ...(storedBody({ text: "锁好的", toolCalls: [{ q: "也锁好的" }] }) as object), text2: "没锁", queries: ["没锁"] };
  expect(bodyIsOpen(old)).toBe(true);
  const rest = storedBody(readmitBody(old));
  expect(bodyIsOpen(rest)).toBe(false);
  expect(openValue(rest, true)).toEqual({ text: "锁好的", toolCalls: [{ q: "也锁好的" }], text2: "没锁", queries: ["没锁"] });
});

it("a token that does not open is a sentence with the second mark, a piece is absent, and the log hears of it once", () => {
  const said: Array<[number, number]> = [];
  onUnopened((key, tokens) => said.push([key, tokens]));
  const at = stored(seal("原来的话"));
  const changed = at.replace(/\.(.)/, (_, c: string) => `.${c === "A" ? "B" : "A"}`);
  const cut = at.slice(0, 40);
  const otherKind = at.replace(`${MARK}t`, `${MARK}j`);
  const otherKey = at.replace(`${MARK}t1`, `${MARK}t2`);
  expect(openText(changed)).toBe(UNOPENED);
  expect(openText(`a ${cut}`)).toBe(`a ${UNOPENED}`);
  expect(openText(otherKey)).toBe(UNOPENED);
  expect(openText(otherKind)).toBe("");
  const body = { ...(storedBody({ text: "x", toolCalls: [1] }) as Record<string, string>) };
  body.toolCalls = body.toolCalls!.replace(/\.(.)/, (_, c: string) => `.${c === "A" ? "B" : "A"}`);
  expect(openValue(body, true)).toEqual({ text: "x" });
  expect(openValue(body.toolCalls, true)).toBeNull();
  expect(said).toEqual([[1, 1]]);
});

it("words that did not open are never written back: refused in a parameter, in `seal` and inside a body", () => {
  for (const write of [() => admit(UNOPENED), () => seal(`前 ${UNOPENED}`), () => sealBody({ note: { text: UNOPENED } })]) {
    expect(write).toThrow(AppError);
    expect(write).toThrow("words_unopened");
  }
  // The sentence without its mark is somebody's own words. And one piece is shown whole or not at all, so the sentence in it is another
  // row's, quoted (what a tool read): nothing is written over, and a reply is not lost for it.
  expect(admit(UNOPENED.slice(0, -1))).toBe(UNOPENED.slice(0, -1));
  for (const piece of [sealPiece([UNOPENED]), (sealBody({ toolCalls: [UNOPENED] }) as unknown as { toolCalls: string }).toolCalls]) {
    expect(openValue(stored(piece as string), true)).toEqual([UNOPENED.slice(0, -1)]);
  }
});

it("a sign of the lock's own that somebody typed is dropped, never refused; what other characters stand near them stays as it is", () => {
  expect([MARK, UNOPENED_MARK]).toEqual(["\uFDD0", "\uFDD2"]);
  const typed = `a${UNOPENED_MARK}b${MARK}c`;
  expect(admit(typed)).toBe("abc");
  expect(admit(JSON.stringify({ text: typed }))).toBe('{"text":"abc"}');
  expect(openText(stored(seal(typed)))).toBe("abc");
  expect(openValue(stored(sealPiece([typed]) as string), true)).toEqual(["abc"]);
  expect([seal(MARK), seal(UNOPENED_MARK), admit(UNOPENED_MARK)]).toEqual(["", "", ""]);
  // U+E000 to U+E002 are characters of old fonts and encodings (Shift_JIS F040–F042): words like any other.
  const old = "外字\uE000\uE001\uE002";
  expect([admit(old), openText(old), openText(stored(seal(old)))]).toEqual([old, old, old]);
  expect(openValue({ text: old }, true)).toEqual({ text: old });
});

it("the last key locks and every listed one opens; without the old one its words do not open", () => {
  const first = stored(seal("旧钥匙"));
  useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS}, 2:${keyOf("b")}`));
  const second = stored(seal("新钥匙"));
  expect(second).toMatch(/^\uFDD0t2\./);
  expect([openText(first), openText(second)]).toEqual(["旧钥匙", "新钥匙"]);
  useTextKeys(parseTextKeys(`2:${keyOf("b")}`));
  expect([openText(first), openText(second)]).toEqual([UNOPENED, "新钥匙"]);
  // The same number with another key opens nothing.
  useTextKeys(parseTextKeys(`1:${keyOf("c")}`));
  expect(openText(first)).toBe(UNOPENED);
});

it("a key that is no key is refused by its place, and never repeated", () => {
  for (const raw of ["", "1:short", keyOf("a"), `0:${keyOf("a")}`, `1:${keyOf("a")},`, `1:${keyOf("a")},1:${keyOf("b")}`, `1:${Buffer.alloc(16, "a").toString("base64")}`]) {
    let said = "";
    try {
      parseTextKeys(raw);
    } catch (err) {
      said = (err as Error).message;
    }
    expect(said).toMatch(/^TEXT_KEYS: /);
    for (const part of raw.split(/[:,]/)) if (part.length > 4) expect(said).not.toContain(part);
  }
  // As `openssl rand -base64 32` prints it, or in base64url.
  const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i * 3));
  expect(parseTextKeys(`7:${bytes.toString("base64url")}`).byNumber.get(7)).toEqual(parseTextKeys(`7:${bytes.toString("base64")}`).byNumber.get(7));
});

it("the service does not start without a key, and says how to make one; a configuration with a wrong one is refused, its value unsaid", async () => {
  const base = { DATABASE_URL: "postgres://x", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };
  expect(loadConfig(base)).toMatchObject({ textKeys: null, sealWords: true });
  expect(loadConfig({ ...base, TEXT_SEAL: "read" }).sealWords).toBe(false);
  expect(() => loadConfig({ ...base, TEXT_SEAL: "off" })).toThrow(/TEXT_SEAL/);
  expect(loadConfig({ ...base, TEXT_KEYS: `3:${keyOf("a")}` }).textKeys!.locking).toBe(3);
  expect(() => loadConfig({ ...base, TEXT_KEYS: "1:notakeyatall" })).toThrow(/TEXT_KEYS: entry 1 is not/);
  expect(() => loadConfig({ ...base, TEXT_KEYS: "1:notakeyatall" })).not.toThrow(/notakeyatall/);
  // The command line reads the two alike, and needs none of the others.
  expect([loadWordsConfig({}), loadWordsConfig({ TEXT_SEAL: "" })]).toEqual([{ textKeys: null, sealWords: true }, { textKeys: null, sealWords: true }]);
  expect(loadWordsConfig({ TEXT_KEYS: `3:${keyOf("a")}`, TEXT_SEAL: "read" })).toMatchObject({ textKeys: { locking: 3 }, sealWords: false });
  expect(() => loadWordsConfig({ TEXT_SEAL: "Read" })).toThrow(/^Invalid configuration: TEXT_SEAL/);
  expect(() => loadWordsConfig({ TEXT_KEYS: "1:notakeyatall" })).toThrow(/^Invalid configuration: TEXT_KEYS: TEXT_KEYS: entry 1 is not/);
  // (A process of its own has no key yet: this one's was given to it before the file.)
  vi.resetModules();
  const fresh = await import("../src/words/known.ts");
  expect(() => fresh.holdTextKeys({ textKeys: null, sealWords: true })).toThrow(/TEXT_KEYS.*does not start without it.*openssl rand -base64 32/);
  expect(() => fresh.holdTextKeys(loadConfig({ ...base, TEXT_KEYS: TEST_TEXT_KEYS }))).not.toThrow();
  expect(() => fresh.holdTextKeys({ textKeys: null, sealWords: true })).not.toThrow();
});
