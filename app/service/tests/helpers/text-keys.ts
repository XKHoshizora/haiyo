import { parseTextKeys, useTextKeys } from "../../src/words/lock.ts";

/**
 * Before each file: one fixed key for what people write (src/words/lock.ts), as a site has its own. In the environment, so that every
 * configuration a test loads and every command it starts has the same; and in this process, for the tests that build an app from a
 * configuration written out by hand. Never a real site's key.
 */
export const TEST_TEXT_KEYS = `1:${Buffer.alloc(32, "haiyo-test-key-").toString("base64")}`;

process.env.TEXT_KEYS = TEST_TEXT_KEYS;
delete process.env.TEXT_SEAL;
useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
