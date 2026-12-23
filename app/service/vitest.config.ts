import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./tests/helpers/sequencer.ts";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/helpers/global-setup.ts"],
    // Before each file: its database at the newest migration (tests/helpers/newest-schema.ts), and passwords at a sixteenth of
    // the work, as the mature frameworks do in their test settings (tests/helpers/password-cost.mjs). And one fixed key for what
    // people write (tests/helpers/text-keys.ts).
    setupFiles: ["tests/helpers/text-keys.ts", "tests/helpers/newest-schema.ts", "tests/helpers/password-cost.mjs"],
    // Each worker has a real Postgres database of its own (tests/helpers/env.ts), emptied between tests: files run side by
    // side, as many at once as there are workers; one worker's files run one after another. `--maxWorkers` changes it.
    maxWorkers: 2,
    // Shards split by measured time, and the longest files start first (tests/helpers/sequencer.ts).
    sequence: { sequencer: DurationSequencer },
    testTimeout: 15_000,
    // A truncate between tests (tests/helpers/harness.ts) can take tens of seconds on a machine that other test runs share.
    hookTimeout: 120_000,
  },
});
