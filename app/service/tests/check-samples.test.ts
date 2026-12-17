import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps the first set balanced and counts the extra held-out choices in the second", () => {
  const script = fileURLToPath(new URL("../scripts/check-samples.mjs", import.meta.url));
  const report = execFileSync(process.execPath, [script], { encoding: "utf8" });
  expect(report).toContain("chat-cards.jsonl: 100 rows, 50 held out");
  const second = report.split("chat-cards-2.jsonl: ")[1];
  expect(second).toContain("104 rows, 64 held out");
  expect(second).toContain("zh 62 (held 38), ja 42 (held 26)");
  expect(second).toContain("own_choices\t64\theld 44\tzh 38\tja 26");
  expect(second).toContain("own_none\t40\theld 20\tzh 24\tja 16");
});
