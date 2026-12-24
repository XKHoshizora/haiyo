// A first opening on a slow line: the page says at once that it is opening (index.html `.opening`), before the app's styles and its script
// have come, and the app takes its place once both are here.
import { test, expect } from "@playwright/test";

const HELD = {
  styles: /\/assets\/index-[^/]+\.css$/,
  script: /\/assets\/index-[^/]+\.js$/,
};

for (const [what, colorScheme, ground] of [
  ["styles", "light", "rgb(241, 239, 253)"],
  ["script", "dark", "rgb(18, 16, 32)"],
]) {
  test(`while the app's ${what} are on the way (${colorScheme}): the name and one line on the page's own ground, then the app`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme, viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    let come;
    const held = new Promise((resolve) => (come = resolve));
    await page.route(HELD[what], async (route) => {
      await held;
      await route.continue();
    });
    await page.goto("/", { waitUntil: "commit" });
    const opening = page.locator(".opening");
    const line = opening.getByRole("status");
    await expect(line).toHaveText("Haiyo 正在加载…");
    // Drawn, not only there: nothing is drawn of a page whose styles are waited for in its head.
    await expect.poll(() => page.evaluate(() => performance.getEntriesByName("first-contentful-paint").length)).toBe(1);
    await expect(line).toHaveCSS("opacity", "1");
    await expect(opening).toHaveCSS("background-color", ground);
    await expect(page.locator("#root > :not(.opening)")).toHaveCount(0);
    come();
    await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
    await expect(opening).toHaveCount(0);
    await context.close();
  });
}
