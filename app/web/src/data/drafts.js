// What is typed in a form that is a page of its own (an Agent's, a provider's) and has not been saved: there again when the same form is
// opened again, after any way out of it or a reload. Kept where my unsent words are and as long (data/unsent.js): in this tab's
// sessionStorage, per account, until it is saved or thrown away or the session ends. Only text goes in: never a File, never a provider's
// key (pages/Providers.jsx keeps it out).
import { defaultStorage } from "./unsent.js";

const PREFIX = "haiyo.form.";
/** Whose drafts are read and written: the account signed in (AuthRoot `confirm`). */
let owner = "";
/** The same in memory: a storage that is not there, is full or refuses still leaves a draft for the ways out of a page. */
const held = new Map();
const placeOf = (key) => `${PREFIX}${owner}.${key}`;

/** Does `what` with the storage; one that refuses kept nothing. */
function quietly(what) {
  try {
    return what(defaultStorage()) ?? null;
  } catch {
    return null;
  }
}

/** From now on the drafts are account `id`'s. */
export const draftsOf = (id) => {
  owner = id;
};
export function peekDraft(key) {
  const place = placeOf(key);
  try {
    return JSON.parse(held.get(place) ?? quietly((storage) => storage?.getItem(place)));
  } catch {
    return null;
  }
}
export function forgetDraft(key) {
  held.delete(placeOf(key));
  quietly((storage) => storage?.removeItem(placeOf(key)));
}
export function saveDraft(key, value) {
  forgetDraft(key); // (A full storage: older words must not come back as if they were these.)
  held.set(placeOf(key), JSON.stringify(value));
  quietly((storage) => storage?.setItem(placeOf(key), held.get(placeOf(key))));
}
/** Every draft of this tab goes, whoever's it is (the session ended or another account signed in). */
export function forgetDrafts() {
  held.clear();
  quietly((storage) => {
    const places = Array.from({ length: storage?.length ?? 0 }, (_, i) => storage.key(i));
    for (const place of places) if (place?.startsWith(PREFIX)) storage.removeItem(place);
  });
}
/** The keys of the drafts of this account written since the page was loaded. */
export const draftKeys = () => [...held.keys()].filter((place) => place.startsWith(placeOf(""))).map((place) => place.slice(placeOf("").length));