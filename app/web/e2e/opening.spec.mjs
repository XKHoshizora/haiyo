// A first opening on a slow line: the page says at once that it is opening (index.html `.opening`), before the app's styles and its script
// have come, and the app takes its place once both are here. Where one of them does not come, the page says that and loads itself again when that
// helps (public/theme.js; its waits and its bounds: tests/opening.test.js).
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

test("the line drops while the app is on its way: one line and a button to press, and the page opens by itself once the line is back", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  let come;
  const held = new Promise((resolve) => (come = resolve));
  let asked = 0;
  await page.route(HELD.script, async (route) => {
    if (asked++ > 0) return route.continue();
    await held;
    return route.abort("internetdisconnected");
  });
  await page.goto("/", { waitUntil: "commit" });
  await expect(page.getByRole("status")).toHaveText("Haiyo 正在加载…");
  await context.setOffline(true);
  come();
  await expect(page.getByRole("alert")).toContainText("没能打开，请检查网络后重新加载");
  // One line in the place of the other, and a button a finger hits.
  await expect(page.getByRole("status")).toHaveCount(0);
  const button = page.getByRole("link", { name: "重新加载" });
  expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await context.setOffline(false);
  await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
  await context.close();
});

for (const what of ["styles", "script"]) {
  test(`the app's ${what} are gone (a page from before a deployment): it loads itself again, and the app is never drawn without them`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    let asked = 0;
    await page.route(HELD[what], (route) => (asked++ === 0 ? route.fulfill({ status: 404, contentType: "application/json", body: "{}" }) : route.continue()));
    await page.goto("/", { waitUntil: "load" });
    await expect(page.locator("#root > :not(.opening)")).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText("Haiyo 正在加载…");
    await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
    await expect(page.locator(".opening")).toHaveCount(0);
    await context.close();
  });
}

test("nothing of ours runs (theme.js did not come either): the page still says so, and its button loads it again", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.route(/\/theme\.js$|\/assets\/index-/, (route) => route.abort());
  await page.goto("/", { waitUntil: "commit" });
  await expect(page.getByRole("status")).toHaveText("Haiyo 正在加载…");
  await expect(page.getByRole("alert")).toContainText("没能打开，请检查网络后重新加载", { timeout: 25_000 });
  await page.unrouteAll();
  await page.getByRole("link", { name: "重新加载" }).click();
  await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
  await context.close();
});
