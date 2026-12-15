import { expect, it } from "vitest";
import { promiseLabel } from "../src/kit/format.js";

it("leaves out the check for a record older than the question", () => {
  expect(promiseLabel({ version: 6 })).toBeNull();
});

it("still reads a continuation in the original reply", () => {
  expect(promiseLabel({ version: 7, promise: { asked: true, continued: true, acted: false } })).toBe("已判断，继续后未调用工具");
});

it.each([
  [false, false, false, "未判断"],
  [true, false, false, "已判断，未跟进"],
  [true, true, false, "已判断，跟进时未调用工具"],
  [true, true, true, "已判断，跟进时调用了工具"],
])("shows how far the two replies got with the three counts %s %s %s", (asked, followed_up, acted, expected) => {
  expect(promiseLabel({ version: 8, promise: { asked, followed_up, acted } })).toBe(expected);
});
