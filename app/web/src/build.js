/**
 * This bundle's build number: a whole number raised by hand whenever the service may start sending something an older bundle draws
 * wrongly. The service says the oldest one it serves (`GET /api/site` `minWebBuild`, when a floor is in force) and an older tab reloads
 * itself (src/staleBuild.js).
 *
 *  - 4 (2026-12-16): group polls and sign-ups with explicit selections.
 *  - 3 (2026-12-16): choices under a reply and the textless tap kind.
 *  - 2 (2026-12-07): an Agent's text reply may carry one picture (pictures in chat); the first build that knows this number at all.
 */
export const WEB_BUILD = 4;
