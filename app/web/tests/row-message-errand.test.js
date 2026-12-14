import { describe, expect, it } from "vitest";
import { rowMessage } from "../src/data/viewmodel.js";

// The chat list shows what an errand brought into my own chat with my Agent: it is news, not housekeeping.
describe("rowMessage: an errand's news is the row", () => {
  const said = { id: "m1", kind: "text", text: "earlier" };
  const notice = (event, text = "…") => ({ id: event, kind: "system", text, system: { event, card: {} } });

  it.each(["errand_received", "errand_line", "errand_vault"])("%s newest: the row is that notice", (event) => {
    const news = notice(event, "大傻春 替 小林 来找 她 谈一件事");
    expect(rowMessage([said, news])).toBe(news);
  });

  it("a notice of another kind still gives way to what was last said", () => {
    expect(rowMessage([said, notice("member_joined")])).toBe(said);
  });

  it("errand news that draws nothing here (hidden, or without words) does not take the row", () => {
    expect(rowMessage([said, { ...notice("errand_line"), hidden: true }])).toBe(said);
    expect(rowMessage([said, notice("errand_line", "")])).toBe(said);
  });
});
