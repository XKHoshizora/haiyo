import { describe, expect, it } from "vitest";
import { BOOKS } from "./fixtures/sent/figures-books.ts";
import { CAUSES } from "./fixtures/sent/figures-causes.ts";
import { LISTS } from "./fixtures/sent/figures-lists.ts";
import { SHORT } from "./fixtures/sent/figures-short.ts";
import { STATEMENTS } from "./fixtures/sent/figures-statements.ts";
import { judged } from "./fixtures/sent/figures.ts";
import { NOT_ORDINARY, SAID } from "./fixtures/sent/figures-said.ts";

/**
 * Every figure made of more than one row of a table somebody sent is right, or what is wrong with it is told (docs/design/2026-12-24):
 * the sheets of two reviewers, 293 calls, and those of the seven causes a third one found (figures-causes.ts), each from the file's bytes to the picture, the totals and the new columns.
 */

const ALL = [...STATEMENTS, ...BOOKS, ...LISTS, ...SHORT, ...CAUSES];

describe("a figure made of a table somebody sent is right, or what is wrong with it is told", () => {
  it.each(ALL.filter((c) => !(c.id in NOT_ORDINARY)).map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const { wrong, told } = await judged(c);
    if (wrong.length > 0 && SAID[id]?.test(told) !== true) expect.fail(`${wrong.join("\n")}\n--- told:\n${told}`);
  });
  it("has every call once, and each exception names one of them", () => {
    expect(ALL.length - CAUSES.length).toBe(293);
    expect(CAUSES.filter((c) => c.id.startsWith("R"))).toHaveLength(19);
    expect(new Set(ALL.map((c) => c.id)).size).toBe(ALL.length);
    for (const id of [...Object.keys(SAID), ...Object.keys(NOT_ORDINARY)]) expect(ALL.some((c) => c.id === id), id).toBe(true);
  });
});
