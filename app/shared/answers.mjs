/**
 * What a page reads of the service, as JSON. Where words in the database did not open, the service shows a sentence with a mark of its own
 * behind it (U+FDD2; app/service/src/words/lock.ts), by which it knows the sentence should it come back. A browser draws the mark as an empty
 * box: a page has the sentence alone, and the service knows that too when a form sends it.
 */
const SENTENCE = "（这段内容打不开了）";
export const parseAnswer = (text) => JSON.parse(text.replaceAll(`${SENTENCE}\uFDD2`, SENTENCE));
