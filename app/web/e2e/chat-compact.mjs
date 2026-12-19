// From app/web: node e2e/chat-compact.mjs. A story outside the service-backed suite: Vite serves only the page
// and its imports, Playwright supplies the three choices (w, d, Escape). No sign-in, service or database.
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import config from "../vite.config.mjs";

const shots = ".work/chat-compact";
const server = await createServer({
  ...config,
  configFile: false,
  envDir: false,
  cacheDir: ".work/chat-compact-vite",
  resolve: { ...config.resolve, preserveSymlinks: true },
  optimizeDeps: { ...config.optimizeDeps, entries: ["e2e/chat-compact.html"] },
  server: { host: "127.0.0.1", port: 0, hmr: false },
  logLevel: "silent",
});

function check(condition, step) {
  if (!condition) throw new Error(step);
}

async function show(browser, width, theme, { reduced = false, fail = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 860 }, reducedMotion: reduced ? "reduce" : "no-preference" });
  let errors = 0;
  page.on("pageerror", () => errors++);
  page.on("console", (event) => { if (["warning", "error"].includes(event.type())) errors++; });
  const url = new URL(`e2e/chat-compact.html?theme=${theme}`, server.resolvedUrls.local[0]).href;
  await page.goto(url);
  check(page.url() === url && await page.title() === "整理前面的对话", "page identity");
  const list = page.locator(".messages");
  await list.locator(".streaming").waitFor();
  check(!await page.locator("vite-error-overlay").count(), "render");
  await page.evaluate(() => document.fonts.ready);
  if (reduced) {
    // Read an older row while the line appears and disappears below the viewport.
    const top = await list.evaluate((node) => {
      node.style.maxHeight = "240px";
      node.scrollTop = 20;
      return node.scrollTop;
    });
    await page.keyboard.press("w");
    const line = list.locator(".gist-divider");
    await line.waitFor();
    check(await line.evaluate((node) => node.getBoundingClientRect().top > node.parentElement.getBoundingClientRect().bottom), "line below view");
    check(top > 0 && await list.evaluate((node) => node.scrollTop) === top, "scroll above line");
    await page.keyboard.press("Escape");
    await line.waitFor({ state: "detached" });
    check(await list.evaluate((node) => node.scrollTop) === top, "scroll after removal");
    await list.evaluate((node) => { node.style.maxHeight = ""; });
  }
  // Start at the newest reply as the chat would. Check every frame, including the frame the line goes in and the
  // one it comes out. A test checking the end alone would miss a scroll the browser corrected in between.
  await list.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    const top = node.scrollTop;
    const kept = node.querySelector('[data-msg="11"]');
    const at = kept.getBoundingClientRect().top;
    window.still = top > 0;
    const sample = () => {
      // The line takes room of its own, opened upwards: what the reader looks at (the rows after it) never moves.
      if (Math.abs(kept.getBoundingClientRect().top - at) > 0.5) window.still = false;
      requestAnimationFrame(sample);
    };
    sample();
  });
  await page.keyboard.press("w");
  const divider = list.locator(".gist-divider");
  await divider.waitFor();
  if (fail) {
    await list.locator(".gist-fold").first().waitFor();
    await page.keyboard.press("Escape");
    await divider.waitFor({ state: "detached" });
    await list.locator(".gist-back").first().waitFor({ state: "detached" });
    check(!await list.locator(".gist-fold, .gist-band, .gist-leaving").count(), "remove");
    check(await page.evaluate(() => window.still), "scroll during failure");
    check(errors === 0, "browser errors or warnings");
    await page.close();
    return;
  }
  if (reduced) {
    await page.waitForTimeout(650);
    check(await divider.evaluate((node) => !node.getAnimations({ subtree: true }).length && getComputedStyle(node.querySelector(".gist-words")).backgroundImage === "none"), "reduced line");
    check(!await list.locator(".gist-fold, .gist-band").count(), "reduced list");
  } else {
    await page.waitForFunction(() => {
      const band = document.querySelector(".gist-band");
      return band && Number(getComputedStyle(band).opacity) > .08;
    }, null, { timeout: 5000 });
    await page.screenshot({ path: `${shots}/working-${theme}-${width}.png` });
    await list.locator(".gist-band").waitFor({ state: "detached" });
    check(await list.locator(".gist-fold").evaluateAll((rows) => rows.length > 0 && rows.every((row) => {
      const style = getComputedStyle(row);
      return Number(style.opacity) === .55 && new DOMMatrix(style.transform).a === .96;
    })), "gather");
  }
  await page.keyboard.press("d");
  await list.locator(".msg-lookups").last().waitFor();
  await list.locator(".gist-back").first().waitFor({ state: "detached" });
  check(await divider.locator("circle").count() === 1 && !await list.locator(".gist-fold").count(), "settle");
  check(await page.evaluate(() => window.still), "scroll during recall");
  if (!reduced) {
    // Like a reader who has seen the reply arrive, look at its foot too, after measuring the unchanged position.
    await list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await page.screenshot({ path: `${shots}/done-${theme}-${width}.png` });
  }
  check(errors === 0, "browser errors or warnings");
  await page.close();
}

let browser;
try {
  await mkdir(shots, { recursive: true });
  await server.listen();
  browser = await chromium.launch();
  for (const width of [390, 1280]) {
    for (const theme of ["light", "dark"]) await show(browser, width, theme);
  }
  await show(browser, 390, "dark", { reduced: true });
  await show(browser, 1280, "light", { fail: true });
  console.log("Passed 6 browser checks and captured 8 screenshots.");
} finally {
  await browser?.close();
  await server.close();
}
