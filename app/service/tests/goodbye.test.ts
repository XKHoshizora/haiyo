import { afterEach, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { goodbyeSpreadMs, GOODBYE_SPREAD_MAX_MS } from "../src/sync/hub.ts";
import { signUp } from "./helpers/actors.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/** A service that stops tells every page so, and how wide to spread its return (src/sync/hub.ts `goodbye`). */
const { app, db } = useApp();
afterEach(closeAllSockets);

it("a page more is a little more time for all of them, up to a minute", () => {
  expect([goodbyeSpreadMs(0), goodbyeSpreadMs(1), goodbyeSpreadMs(300), goodbyeSpreadMs(1000)]).toEqual([0, 50, 15_000, 50_000]);
  expect(goodbyeSpreadMs(100_000)).toBe(GOODBYE_SPREAD_MAX_MS);
});

it("every open page hears the goodbye with the same width; nobody else's socket is touched", async () => {
  const [ann, bob] = [await signUp(app, "ann"), await signUp(app, "bob")];
  const staying = await connect(app, ann);
  const stopping = await buildApp(
    { config: app.deps.config, db },
    { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false },
  );
  await stopping.ready();
  const pages = [await connect(stopping, ann), await connect(stopping, ann), await connect(stopping, bob)];
  await stopping.close();
  for (const page of pages) expect(await page.closed).toEqual({ code: 1012, reason: "150" });
  expect(staying.isClosed).toBe(false);
});
