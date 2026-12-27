// What the cards of a message say, as plain lines: for 选择文字 (pages/PickWords.jsx), as much of a card is in buttons and links, whose words no
// press and no drag can select. A card marks each of its lines where it draws it: `data-line=""`, the line is the element's text; `data-line="…"`, the
// line as given, where its parts stand apart on the card (a row of a poll). So a line is worded once, by the card, and read in the card's order.

/** The lines of the cards in `row` (a message's), as they stand now: `{above, below}` the message's own words (`below`: all of them when it has none). */
export function cardLines(row) {
  const lines = { above: [], below: [] };
  const words = row?.querySelector(".bubble, .errand-opening");
  for (const el of row?.querySelectorAll("[data-line]") ?? []) {
    const line = (el.getAttribute("data-line") || el.textContent).trim();
    const first = words && words.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING;
    if (line) lines[first ? "above" : "below"].push(line);
  }
  return lines;
}
