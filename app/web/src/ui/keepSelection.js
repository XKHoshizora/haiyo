// What is selected in a text, kept while other nodes take the place of those that hold it: the message stored at the end of a reply takes the
// place of the bubble it was written in, and a selection goes with the nodes it lies in.

const lengthTo = (host, node, offset) => {
  const range = document.createRange();
  range.setStart(host, 0);
  range.setEnd(node, offset);
  return range.toString().length;
};

/** The place `offset` characters into the text of `host`: between two nodes, the end of the one before (`ends`) or the start of the next. */
function pointAt(host, offset, ends) {
  const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let left = offset;
  while (walk.nextNode()) {
    const { length } = walk.currentNode;
    if (left < length || (ends && left === length)) return [walk.currentNode, left];
    left -= length;
  }
  return null;
}

/** What is selected of `host`'s text, or null: nothing, or nothing that begins or ends in it. An end that lies elsewhere stays the place it is. */
export function selectionIn(host) {
  const selection = document.getSelection();
  if (!host || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const { startContainer, startOffset, endContainer, endOffset } = selection.getRangeAt(0);
  const begins = host.contains(startContainer);
  const ends = host.contains(endContainer);
  if (!begins && !ends) return null;
  const text = host.textContent;
  const from = begins ? lengthTo(host, startContainer, startOffset) : 0;
  const words = text.slice(from, ends ? lengthTo(host, endContainer, endOffset) : undefined);
  let nth = 0;
  for (let at = text.indexOf(words); at >= 0 && at < from; at = text.indexOf(words, at + 1)) nth += 1;
  return {
    words,
    nth,
    start: begins ? null : [startContainer, startOffset],
    end: ends ? null : [endContainer, endOffset],
    backward: selection.anchorNode === endContainer && selection.anchorOffset === endOffset,
  };
}

/**
 * Selects in `host` what `held` (`selectionIn`) was: the same words, at the same one of the places where they stand (`nth`, counted from
 * the text's beginning: how far from there they are changes when the marks before them are drawn).
 */
export function selectAgain(host, held) {
  if (!host || !held) return;
  const text = host.textContent;
  let at = text.indexOf(held.words);
  for (let n = 0; n < held.nth && at >= 0; n += 1) at = text.indexOf(held.words, at + 1);
  if (at < 0) return;
  const start = held.start ?? pointAt(host, at, false);
  const end = held.end ?? pointAt(host, at + held.words.length, true);
  if (!start?.[0].isConnected || !end?.[0].isConnected) return;
  const [anchor, focus] = held.backward ? [end, start] : [start, end];
  document.getSelection().setBaseAndExtent(...anchor, ...focus);
}
