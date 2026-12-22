/**
 * The page 「需要帮助时」 (docs/design/2026-12-23-someone-in-distress.md): the phone numbers of ./help-lines.json, public beside the terms.
 *
 * Off until the owner has looked at every number on its own source page: with `false` there is no page, no row in 设置, no link under
 * the sign-in, and no Agent names the page (app/service/src/agents/runtime/prompt.ts `carePassage`). This one word turns all of them on
 * together, so that an Agent never sends anybody to a page that is not there.
 */
export const HELP_PAGE_OPEN = false;

/** What the page is called in the app, and so what an Agent calls it. */
export const HELP_PAGE_NAME = "需要帮助时";
