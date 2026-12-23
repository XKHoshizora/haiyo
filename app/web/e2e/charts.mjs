// From app/web: node e2e/charts.mjs. The charts under an Agent's table, light and dark, on the narrowest phone, a usual one and a desk:
// eighteen pictures in .work/charts (`three`: bars, a share, a line; `more`: two columns, below zero, two lines; `long`: long names and
// amounts in the millions). Vite serves only the page and its imports: no sign-in, service or database.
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

/** What of a chart reaches out of its card's inside: a box, or the words in one. */
const outside = (figures) => figures.flatMap((figure, at) => {
  const style = getComputedStyle(figure);
  const box = figure.getBoundingClientRect();
  const [left, right] = [box.left + parseFloat(style.paddingLeft) - 0.5, box.right - parseFloat(style.paddingRight) + 0.5];
  const beyond = (r) => r.width > 0 && (r.left < left || r.right > right);
  const out = [...figure.querySelectorAll("*")].filter((node) => !node.closest("svg:not(.chart-ring), .chart-plot") && beyond(node.getBoundingClientRect())).map((node) => node.localName);
  const words = document.createTreeWalker(figure, NodeFilter.SHOW_TEXT);
  while (words.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(words.currentNode);
    if ([...range.getClientRects()].some(beyond)) out.push(words.currentNode.data);
  }
  if (box.right > innerWidth || figure.scrollWidth > figure.clientWidth) out.push("the card");
  return out.map((what) => `${at}: ${what}`);
});

async function show(browser, width, theme) {
  const phone = width < 1000;
  const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2, isMobile: phone, hasTouch: phone });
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
  const fits = async (when) => {
    const out = await charts.evaluateAll(outside);
    check(out.length === 0, `wider than its card, ${when} (${theme}, ${width}): ${out.join(" | ")}`);
    // A number is never broken over two lines, nor are the words 最高 and 最低.
    const broken = await charts.locator("td.cell-num, dd b, dt").evaluateAll((cells) => cells.map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1 ? cell.textContent : "";
    }).filter((text) => text !== ""));
    check(broken.length === 0, `broken over two lines, ${when} (${theme}, ${width}): ${broken.join(" | ")}`);
  };
  await fits("closed");
  // Every bar of one chart starts and ends in the same track, in all its tables, or their lengths would not compare; and there is room for one.
  const tracks = await charts.evaluateAll((all) => all.map((figure) => [...new Set([...figure.querySelectorAll(".chart-track")].map((t) => { const r = t.getBoundingClientRect(); return `${Math.round(r.left)}+${Math.round(r.width)}`; }))]));
  check(tracks.every((of) => of.length <= 1 && of.every((t) => Number(t.split("+")[1]) >= 24)), `tracks of one width (${theme}, ${width}): ${JSON.stringify(tracks)}`);
  const boxes = await Promise.all(Array.from({ length: await charts.count() }, (_, i) => charts.nth(i).boundingBox()));
  for (const [name, first, last] of [["three", boxes[0], boxes[2]], ["more", boxes[3], boxes[5]], ["long", boxes[6], boxes[8]]]) {
    const y = Math.max(0, first.y - 210);
    await page.screenshot({ path: `${shots}/${name}-${theme}-${width}.png`, clip: { x: 0, y, width, height: last.y + last.height + 12 - y } });
  }
  // The numbers of a line open without opening the file.
  const details = charts.nth(2).locator("details");
  await details.locator("summary").click();
  check(await details.evaluate((node) => node.open) && await details.locator("tbody tr").count() === 40, "the numbers of a line");
  if (phone) check(await charts.locator("summary").evaluateAll((all) => all.every((s) => { const r = s.getBoundingClientRect(); return r.height >= 44 && r.width >= 44; })), `数字 is too small for a finger (${theme}, ${width})`);
  await charts.locator("details").evaluateAll((all) => all.forEach((node) => { node.open = true; }));
  await fits("with its numbers open");
  check(errors === 0, "browser errors or warnings");
  await page.close();
}

let browser;
try {
  await mkdir(shots, { recursive: true });
  await server.listen();
  browser = await chromium.launch();
  for (const width of [320, 390, 1280]) for (const theme of ["light", "dark"]) await show(browser, width, theme);
  console.log(`Captured 18 screenshots in app/web/${shots}.`);
} finally {
  await browser?.close();
  await server.close();
}
