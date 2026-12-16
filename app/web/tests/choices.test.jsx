// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ChoiceCard } from "../src/pages/ChoiceCard.jsx";
import { hitText, searchHitView, toView } from "../src/data/viewmodel.js";
import { createActions } from "../src/data/actions.js";
import * as M from "../src/data/model.js";
import { lastPreview } from "../src/state/selectors.js";
import { ANN, G1, ME_ID, group, syncOf, wire } from "./fixtures.js";

afterEach(cleanup);

it("the response alone closes the held question, and removal takes the answer and its quotes along", async () => {
  const offer = wire(G1, 1, ANN, "请选", { card: { ...card, askedId: ME_ID } });
  const tap = wire(G1, 2, ME_ID, "", { kind: "tap", tap: { card: 1, option: 1, label: "周日", preview: "[选项] 周日" } });
  delete tap.text;
  let model = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [offer]));
  const api = { tapChoice: vi.fn().mockResolvedValue({ message: tap }) };
  const { actions } = createActions({
    getModel: () => model, setModel: next => { model = next; }, api, uuid: () => "key", now: Date.now, epoch: () => 1,
  });
  expect(await actions.tapChoice(G1, 1, 1)).toEqual({ ok: true });
  expect(api.tapChoice).toHaveBeenCalledWith(G1, 1, { option: 1, clientTxn: "key" });
  expect(model.messages[G1][0].card.selected).toBe(1);
  expect(model.messages[G1][1].tap.option).toBe(1);
  const quoted = wire(G1, 3, ANN, "收到", { replyTo: { seq: 2, visible: true, text: tap.tap.preview } });
  model = M.applyPosted(model, quoted);
  const stripped = M.applyRemoved(model, G1, 1).messages[G1];
  expect(stripped.slice(0, 2).every(m => m.removed)).toBe(true);
  expect(stripped[2].replyTo).toEqual({ seq: 2, visible: false });
});
const card = { question: "哪一天？", options: ["周六", "周日"], closesAt: new Date(Date.now()+86400000).toISOString(), closed: null };
it("only the person asked can use the labelled buttons and a choice stays checked", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: true });
  const draw = (mine, selected = null) => <ChoiceCard card={{ ...card, selected }} mine={mine} maker="甲" asked="乙" onPick={pick} />;
  const { rerender } = render(draw(false));
  expect(screen.getByRole("group", { name: card.question })).toBeTruthy();
  expect(screen.getByText(/问的是乙/)).toBeTruthy();
  expect(screen.getAllByRole("button").every(b => b.disabled)).toBe(true);
  rerender(draw(true));
  fireEvent.click(screen.getByRole("button", { name: "周日" }));
  expect(pick).toHaveBeenCalledWith(1);
  await screen.findByText("已选周日");
  rerender(draw(true, 1));
  expect(screen.getByRole("button", { pressed: true }).disabled).toBe(true);
});
it("a textless tap has plain words in the chat list and search", () => {
  const tap = wire(G1, 1, ME_ID, "", { kind: "tap", tap: { card: 0, option: 1, label: "周日", preview: "[选项] 周日" } });
  delete tap.text;
  const state = toView(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [tap])), { now: Date.now() });
  expect(lastPreview(state, state.convs[G1])).toBe("你：[选项] 周日");
  expect(hitText(searchHitView(tap, { meId: ME_ID, now: Date.now() }), "周日")).toContain("[选项] 周日");
  const offered = wire(G1, 2, ANN, "请选", { card });
  expect(hitText(searchHitView(offered, { meId: ME_ID, now: Date.now() }), "周日")).toContain("周日");
});
