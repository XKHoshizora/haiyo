// What the parts of the walk share: the screens a stranger has (a phone in the hand, a window on a desk, the narrowest phone), the site as it is open to
// strangers, and `look` — one screen of the way in the light theme and in the dark one, with what a person would trip over measured on
// the spot (measure.mjs). What is measured is only a help: every picture is there to be looked at.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect } from "../support/fixtures.mjs";
import { canControlService, restartService } from "../support/control.mjs";
import { judgeStub } from "../support/judge-stub.mjs";
import { modelStub } from "../support/model-stub.mjs";
import { openAgentDetail } from "../support/app.mjs";
import { measure } from "./measure.mjs";

const SHOTS = (process.env.WALK_SHOTS ?? "").trim();
const SCREENS = {
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1280, height: 800 } },
  narrow: { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
};
const screen = () => test.info().project.name;

/** The switches as a site open to strangers has them: the suite's service starts with most of them off. */
const OPEN_SITE = {
  LEGAL: JSON.stringify({ required: true }),
  SOCIAL: JSON.stringify({ enabled: true }),
  FRIENDS: JSON.stringify({ groups: true }),
  CHAT_CHOICES: "on",
  ATTACHMENTS_PER_MESSAGE: "10",
  SITE_MODEL_OFFICE: "on",
  // (What is worth remembering is noted a second after a talk has gone quiet, not ten minutes later: it is one of the screens.)
  MEMORY: JSON.stringify({ quietMs: 1000, groupQuietMs: 1000, dreamSweepMs: 86_400_000 }),
};

/** A scripted step's usage: one output token, so that a whole evening's talk fits in the suite's one-point day. */
export const SMALL = { usage: { input: 20, output: 1 } };

export const isPhone = () => screen() !== "desktop";
/** The context options of a person holding this run's screen. */
export const screenOf = () => SCREENS[screen()];

/**
 * For the top of each part: the site as strangers meet it, and both stand-in models empty before each part and after it (an answer that a
 * failed part left hanging would hold its Agent on a site kept between runs).
 */
export function onAnOpenSite() {
  test.beforeAll(async () => {
    // (Asked here and not as the file is read, which is before the setup has started the service.)
    test.skip(!canControlService, "needs the local service, its model stub and its database");
    // (A system kept between runs, playwright.config.mjs, is an open site already.)
    if (process.env.WALK_KEPT !== "1") await restartService(OPEN_SITE);
  });
  const empty = async () => {
    await modelStub.reset();
    await judgeStub.reset();
  };
  test.beforeEach(empty);
  test.afterEach(empty);
}

/** The site as one that really sends mail (the suite's keeps it in its outbox): what a stranger reads after registering is about their inbox. */
export const sendsMail = (page) =>
  page.route("**/api/site", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), mailDelivered: true } });
  });

/**
 * This screen as it is now, light and dark: `<name>-<phone|desktop|narrow>-<light|dark>.png` in WALK_SHOTS, and what `measure` met there as lines
 * of `found-<phone|desktop|narrow>.txt`. `settle`: how long what moves may finish.
 */
export async function look(page, name, { settle = 350, themes = ["light", "dark"] } = {}) {
  if (SHOTS === "") return;
  mkdirSync(SHOTS, { recursive: true });
  const size = screen();
  for (const scheme of themes) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(scheme === "dark");
    await page.waitForTimeout(settle);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${size}-${scheme}.png`) });
    const found = await page.evaluate(measure, { touch: isPhone() });
    const lines = found.sideways > 0 ? [`sideways ${found.sideways}px`] : [];
    // (The dark theme changes colours only: what does not depend on them is said once.)
    for (const kind of scheme === "light" ? ["small", "unnamed", "cut", "faint", "under16"] : ["faint"]) for (const x of new Set(found[kind])) lines.push(`${kind}: ${x}`);
    appendFileSync(path.join(SHOTS, `found-${size}.txt`), `## ${name} (${scheme})\n${lines.map((l) => `- ${l}\n`).join("")}`);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

/** The app opened afresh at its list, what it lists read (a slow machine takes seconds, and 正在读取… is not the screen to look at). */
export async function home(page) {
  await page.goto("/");
  await expect(page.locator(".list-col .rows .row, .list-col .start-here").first()).toBeVisible({ timeout: 30_000 });
}

/** The page of my Agent `name` from wherever I am (a phone's open conversation has no tab bar). */
export async function agentPage(page, name) {
  await page.goto("/");
  return openAgentDetail(page, name);
}

export { test, expect };
