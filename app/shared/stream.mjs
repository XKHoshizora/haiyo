/**
 * The most characters a page keeps (and shows) of a reply being written, and of its thinking: what a run streams beyond them is dropped
 * (app/web/src/data/model.js). The service keeps no more than one beyond them for a page that comes back (app/service/src/sync/hub.ts): enough
 * for it to end at the same place, and to say that there was more.
 */
export const STREAM_CHARS = 20000;
