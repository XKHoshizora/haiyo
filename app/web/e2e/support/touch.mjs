/**
 * How wide and how high the place is where a finger hits `locator`, in px: asked of the page point by point from its middle outwards, so that a reach
 * that something clips, or that lies under a neighbour, does not count — which the numbers of a stylesheet cannot say.
 */
export const hitArea = (locator) =>
  locator.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
    const { left, top, width, height } = el.getBoundingClientRect();
    const hits = (x, y) => el.contains(document.elementFromPoint(x, y));
    const reach = (dx, dy) => {
      let far = 0;
      while (far < 60 && hits(left + width / 2 + dx * (far + 0.5), top + height / 2 + dy * (far + 0.5))) far += 0.5;
      return far;
    };
    return { width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1) };
  });
