// From app/web: node e2e/charts.mjs. The charts under an Agent's table, light and dark, at a phone's width and a desk's: eight pictures in
// .work/charts (`three`: bars, a share, a line; `more`: two columns, below zero, two lines). Vite serves only the page and its imports: no sign-in, service or database.
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import config from "../vite.config.mjs";

const shots = ".work/charts";
const server = await createServer({
  ...config,
  configFile: false,
  envDir: false,
  cacheDir: ".work/charts-vite",
  resolve: { ...config.resolve, preserveSymlinks: true },
  optimizeDeps: { ...config.optimizeDeps, entries: ["e2e/charts.html"] },
  server: { host: "127.0.0.1", port: 0, hmr: false },
  logLevel: "silent",
});

function check(condition, step) {
  if (!condition) throw new Error(step);
}

async function show(browser, width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
  let errors = 0;
  page.on("pageerror", () => errors++);
  page.on("console", (event) => { if (["warning", "error"].includes(event.type())) errors++; });
  await page.goto(new URL(`e2e/charts.html?theme=${theme}`, server.resolvedUrls.local[0]).href);
  const charts = page.locator(".chart-preview");
  await charts.first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  // As tall as the list, so that one picture holds every drawing.
  const height = await page.locator(".messages").evaluate((node) => node.scrollHeight);
  await page.setViewportSize({ width, height: height + 40 });
  // Nothing scrolls sideways: not the page, not a chart; no word of one leaves its frame.
  check(await charts.evaluateAll((all) => all.every((figure) => {
    const box = figure.getBoundingClientRect();
    return figure.scrollWidth <= figure.clientWidth + 1 && box.right <= innerWidth && [...figure.querySelectorAll("th, td, dd, strong, span")].every((node) => node.getBoundingClientRect().right <= box.right + 0.5);
  })), `a chart is wider than its place (${theme}, ${width})`);
  // A number is never broken over two lines.
  check(await charts.locator("td.cell-num, dd b").evaluateAll((cells) => cells.every((cell) => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size <= 1;
  })), `a number is broken (${theme}, ${width})`);
  // Every bar of one drawing starts and ends in the same track, or their lengths would not compare.
  check(await charts.locator("table").evaluateAll((tables) => tables.every((table) => new Set([...table.querySelectorAll(".chart-track")].map((t) => Math.round(t.getBoundingClientRect().width))).size <= 1)), "tracks of one width");
  const boxes = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => charts.nth(i).boundingBox()));
  for (const [name, first, last] of [["three", boxes[0], boxes[2]], ["more", boxes[3], boxes[5]]]) {
    const y = Math.max(0, first.y - 210);
    await page.screenshot({ path: `${shots}/${name}-${theme}-${width}.png`, clip: { x: 0, y, width, height: last.y + last.height + 12 - y } });
  }
  // The numbers of a line open without opening the file.
  const details = charts.nth(2).locator("details");
  await details.locator("summary").click();
  check(await details.evaluate((node) => node.open) && await details.locator("tbody tr").count() === 40, "the numbers of a line");
  check(errors === 0, "browser errors or warnings");
  await page.close();
}

let browser;
try {
  await mkdir(shots, { recursive: true });
  await server.listen();
  browser = await chromium.launch();
  for (const width of [390, 1280]) for (const theme of ["light", "dark"]) await show(browser, width, theme);
  console.log(`Captured 8 screenshots in app/web/${shots}.`);
} finally {
  await browser?.close();
  await server.close();
}
