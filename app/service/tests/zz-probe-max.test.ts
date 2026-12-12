import { it } from "vitest";

// A throwaway probe (2026-12-13), to be deleted: it showed that an Agent saved at `max` on a Chat Completions provider model
// that lists no levels gets 400 when that `max` is sent back unchanged (PATCH { name, reasoning: "max" }); it got 200 before
// unlistedLevels. See the report of the work that left this file.
it.skip("probe (delete this file)", () => {});
