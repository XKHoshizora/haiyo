/**
 * How wide and how high the place is where a finger hits `locator`, in px: asked of the page point by point from its middle outwards, so that a reach
 * that something clips, or that lies under a neighbour, does not count — which the numbers of a stylesheet cannot say. `x`: asked there across the
 * page, not at its middle (where a neighbour is that is not as wide).
 */
export const hitArea = (locator, x = null) =>
  locator.evaluate((el, at) => {
    el.scrollIntoView({ block: "center" });
    const { left, top, width, height } = el.getBoundingClientRect();
    const middle = at ?? left + width / 2;
    const hits = (px, py) => el.contains(document.elementFromPoint(px, py));
    const reach = (dx, dy) => {
      let far = 0;
      while (far < 60 && hits(middle + dx * (far + 0.5), top + height / 2 + dy * (far + 0.5))) far += 0.5;
      return far;
    };
    return { width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1) };
  }, x);

/** The engine `page` runs in: "chromium" or "webkit". */
export const engineOf = (page) => page.context().browser().browserType().name();

/** A finger of the DevTools protocol's: a real touch, by which Chromium itself scrolls, selects and clicks as well. */
async function realFinger(page) {
  const cdp = await page.context().newCDPSession(page);
  return {
    send: (kind, point) => cdp.send("Input.dispatchTouchEvent", { type: `touch${kind}`, touchPoints: kind === "End" ? [] : [point] }),
    leave: () => cdp.detach(),
  };
}

/** The events a finger at `at` makes, sent to what lies under it: the app's own handlers hear them, the browser does nothing by them. */
async function eventsOfFinger(page, at) {
  const under = (await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), at)).asElement();
  const pointer = { Start: "pointerdown", Move: "pointermove", End: "pointerup" };
  return {
    send: async (kind, { x, y }) => {
      const touch = { identifier: 1, clientX: x, clientY: y };
      const down = kind === "End" ? [] : [touch];
      await under.dispatchEvent(pointer[kind], { clientX: x, clientY: y, pointerId: 2, pointerType: "touch", isPrimary: true });
      await under.dispatchEvent(`touch${kind.toLowerCase()}`, { touches: down, targetTouches: down, changedTouches: [touch] });
    },
    leave: () => under.dispose(),
  };
}

/**
 * One finger on the page: down at `from`, along `path` (points, `stepMs` between them), still for `holdMs`, up. In Chromium it is a real touch. WebKit lends
 * a test nothing but a tap: there the app is told of the finger by its events, which tests what the app does with it, not what the browser does.
 */
export async function finger(page, from, { path = [], stepMs = 0, holdMs = 0 } = {}) {
  const hand = engineOf(page) === "webkit" ? await eventsOfFinger(page, from) : await realFinger(page);
  await hand.send("Start", from);
  for (const point of path) {
    await hand.send("Move", point);
    if (stepMs) await page.waitForTimeout(stepMs);
  }
  if (holdMs) await page.waitForTimeout(holdMs);
  await hand.send("End", path.at(-1) ?? from);
  await hand.leave();
}
