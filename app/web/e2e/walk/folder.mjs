// Read before anything of the suite is (support/env.mjs takes it as it loads): the walk empties and fills a folder of its own, not the suite's.
process.env.E2E_OUTPUT_DIR = "walk/test-results";
