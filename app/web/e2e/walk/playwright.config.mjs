// A stranger's first half hour, walked and photographed (see walk.mjs). Not part of the suite: its files end in `.walk.mjs`, which the
// suite's own configuration does not match. From app/web: `npx playwright test -c e2e/walk/playwright.config.mjs`, with a port and a
// database of its own (E2E_PORT, E2E_DATABASE) beside another run; `--project phone`, `desktop` or `narrow` (320 px) for one of the screens,
// `--grep` for one part of the way. The pictures go to the folder WALK_SHOTS names (none are taken without it).
import "./folder.mjs";
import suite from "../playwright.config.mjs";

export default {
  ...suite,
  testDir: ".",
  testMatch: /\.walk\.mjs$/,
  timeout: 300_000,
  // WALK_KEPT=1: a local system somebody started already and keeps between runs (E2E_CONTROL_URL, E2E_CONTROL_TOKEN, E2E_STUB_URL say where).
  globalSetup: process.env.WALK_KEPT === "1" ? undefined : "../global-setup.mjs",
  reporter: [["list"]],
  projects: [{ name: "phone" }, { name: "desktop" }, { name: "narrow" }],
};
