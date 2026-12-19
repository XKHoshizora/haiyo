import { expect, it } from "vitest";
import { mailTime } from "../src/admin/mail.ts";

it("a mail gives the moment in the site's own zone, with the offset", () => {
  expect(mailTime(new Date("2026-12-19T02:20:04.685Z"), "Asia/Tokyo")).toBe("2026-12-19 11:20（UTC+09:00）");
  expect(mailTime(new Date("2026-12-19T02:20:04.685Z"), "America/New_York")).toBe("2026-12-18 21:20（UTC-05:00）");
  expect(mailTime(new Date("2026-12-19T02:20:04.685Z"), "UTC")).toBe("2026-12-19 02:20（UTC）");
});
