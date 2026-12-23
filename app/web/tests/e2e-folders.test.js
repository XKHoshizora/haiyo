// The walk (e2e/walk) is run beside the ordinary browser suite, or after it while somebody still reads what that left: each clears the folder it
// writes to when it starts, so each has its own, for Playwright's evidence and for the log of its service alike.
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  delete process.env.E2E_OUTPUT_DIR;
  vi.resetModules();
});

const foldersOf = async (config) => {
  vi.resetModules();
  const { outputDir } = (await import(config)).default;
  return { outputDir, logs: (await import("../e2e/support/env.mjs")).OUTPUT_DIR };
};

it("the walk writes its evidence and its service's log to a folder of its own, never to the suite's", async () => {
  const suite = await foldersOf("../e2e/playwright.config.mjs");
  const walk = await foldersOf("../e2e/walk/playwright.config.mjs");
  expect(suite.logs).toBe(suite.outputDir);
  expect(walk.logs).toBe(walk.outputDir);
  expect(walk.outputDir.startsWith(suite.outputDir)).toBe(false);
  // (Git leaves out every folder of this name.)
  expect(walk.outputDir).toMatch(/e2e[\\/]walk[\\/]test-results$/);
});
