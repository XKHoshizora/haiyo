import { describe, expect, it } from "vitest";
import { BOOKS } from "./fixtures/sent/figures-books.ts";
import { CAUSES } from "./fixtures/sent/figures-causes.ts";
import { LISTS } from "./fixtures/sent/figures-lists.ts";
import { RECEIPTS } from "./fixtures/sent/figures-receipt.ts";
import { SECOND } from "./fixtures/sent/figures-second.ts";
import { SHORT } from "./fixtures/sent/figures-short.ts";
import { STATEMENTS } from "./fixtures/sent/figures-statements.ts";
import { THIRD } from "./fixtures/sent/figures-third.ts";
import { judged } from "./fixtures/sent/figures.ts";
import { NOT_ORDINARY, SAID } from "./fixtures/sent/figures-said.ts";

/**
 * Every figure made of more than one row of a table somebody sent is right, or the receipt's own words show what is wrong with it
 * (docs/design/2026-12-24): the sheets of four reviewers, each from the file's bytes to the picture, the totals and the new columns.
 */

const FIRST = [...STATEMENTS, ...BOOKS, ...LISTS, ...SHORT];
const ALL = [...FIRST, ...RECEIPTS, ...CAUSES, ...SECOND, ...THIRD];

describe("a figure made of a table somebody sent is right, or what is wrong with it is told", () => {
  it.each(ALL.filter((c) => !(c.id in NOT_ORDINARY)).map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const { wrong, told } = await judged(c);
    if (wrong.length > 0 && (c.shows ?? SAID[id])?.test(told) !== true) expect.fail(`${wrong.join("\n")}\n--- told:\n${told}`);
  });
  it("has every call of the reviewers once, and each exception names one of them", () => {
    expect([FIRST.length, RECEIPTS.length]).toEqual([293, 39]);
    expect(new Set(ALL.map((c) => c.id)).size).toBe(ALL.length);
    for (const id of [...Object.keys(SAID), ...Object.keys(NOT_ORDINARY)]) expect(ALL.some((c) => c.id === id), id).toBe(true);
  });
});
