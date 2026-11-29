import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Errands, integration part 2, seam 6: the README says what the built service does — the four routes' contracts (not "404 until built"),
 * the sweep's real behaviour whatever the switches, `mine[].subjectId` and the owner's withdrawal only while errands are on, and the ask's
 * answers with the reciprocal ask. (The card's reason and line when the other side ended access, and the names as stored with the errand,
 * are pinned with the wire shapes: web tests/errand-wire.test.jsx.) Each statement is checked against the code by the tests named beside
 * it in the integration report.
 */
const README = readFileSync("README.md", "utf8").replace(/\s+/g, " ");

describe("README, Errands", () => {
  it("no route is said to be unbuilt any more", () => {
    expect(README).not.toContain("404 until errands are built");
    expect(README).not.toContain("**Not built yet**");
  });

  it.each([
    ["withdraw", "撤回: A, while the errand is `drafting` or `holding` → 200 `{\"ok\": true}`"],
    ["end", "结束: A or B, while the errand is `open` → 200 `{\"ok\": true}`"],
    ["notes", "The errand's owner A, while it is live → 200 `{\"applied\": boolean}`"],
    ["every route", "404 `not_found` for anyone but who may press it, for an errand not in a state it answers, an unknown one, and while either switch is off (`ERRANDS.enabled`, `SOCIAL.enabled`); 20 a minute a principal (429)"],
    ["sweepMs", "how often the errands' sweep runs — whatever the switches say: with either switch off (`enabled`, `SOCIAL.enabled`) it only ends what is still live"],
    ["subjectId", "Only while `ERRANDS.enabled` (errands): `mine` also lists the rows whose subject is one of your Agents"],
    ["withdrawal", "Only while `ERRANDS.enabled`: a subject that is an Agent may also be withdrawn by its owner"],
    ["reciprocal ask", "the reciprocal ask — the other owner's Agent asking back while an errand toward it has not been posted yet (`drafting`, `holding`) — answers `unavailable`"],
  ])("%s", (_name, text) => {
    expect(README).toContain(text);
  });
});
