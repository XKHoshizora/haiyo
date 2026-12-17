// Display fences are a small line format. A bad field anywhere leaves the whole source as code.
const levels = new Map([["很高", 100], ["较高", 80], ["中等", 60], ["较低", 40], ["很低", 20]]);
const columns = (line) => line.split(/[|｜]/).map((s) => s.trim());
const NOTE = /^注\s*[:：]/;

function rows(source, min, max, parse) {
  if (typeof source !== "string") return null;
  const lines = source.trim().split(/\r?\n/).map((s) => s.trim());
  let note = "";
  if (NOTE.test(lines.at(-1))) {
    note = lines.pop().replace(NOTE, "").trim();
    if (!note) return null;
  }
  if (lines.length < min || lines.length > max) return null;
  const items = [];
  for (const line of lines) {
    if (!line || NOTE.test(line)) return null;
    const item = parse(line);
    if (!item) return null;
    items.push(item);
  }
  return { items, note };
}

export function parseRatings(source) {
  const card = rows(source, 1, 12, (line) => {
    const fields = columns(line);
    const [name, level, reason] = fields;
    const percent = levels.get(level);
    if (!name || !percent || fields.length > 3 || reason === "") return null;
    return { name, level, reason, percent };
  });
  return card && { items: card.items, note: card.note || "这是 Agent 的看法" };
}

function parseBox(text) {
  let chips = [];
  const bracket = text.search(/[\[\]［］【】]/);
  if (bracket !== -1) {
    const suffix = text.slice(bracket);
    if (!/^[\[［【][^\[\]［］【】]+[\]］】]$/.test(suffix)) return null;
    chips = suffix.slice(1, -1).split(/[,，]/).map((s) => s.trim());
    if (chips.length > 6 || chips.includes("")) return null;
    text = text.slice(0, bracket).trim();
  }
  // A URL may itself be the name, including its scheme and port. All fields stay plain text.
  const colon = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? -1 : text.search(/[:：]/);
  const name = (colon < 0 ? text : text.slice(0, colon)).trim();
  const line = colon < 0 ? "" : text.slice(colon + 1).trim();
  if (!name || /^[*＊]/.test(name) || (colon >= 0 && !line)) return null;
  return { name, line, chips };
}

export function parseLayers(source) {
  const card = rows(source, 2, 8, (line) => {
    const main = /^[*＊]/.test(line);
    const fields = columns(main ? line.slice(1) : line);
    if (fields.length > 6) return null;
    const boxes = fields.map(parseBox);
    return boxes.includes(null) ? null : { main, boxes };
  });
  return card && { layers: card.items, note: card.note };
}

/** The checked code and its pre with a frame and copy button cost four elements. A display card replaces them. */
export function extraCardElements(kind, source) {
  if (kind === "ratings") {
    const card = parseRatings(source);
    return card ? 3 + card.items.reduce((n, item) => n + 6 + Number(Boolean(item.reason)), 0) - 4 : 0;
  }
  if (kind === "layers") {
    const card = parseLayers(source);
    if (!card) return 0;
    let count = 2 + Number(Boolean(card.note));
    for (const { boxes } of card.layers) {
      count += 2;
      for (const { line, chips } of boxes) count += 2 + Number(Boolean(line)) + (chips.length ? 1 + chips.length : 0);
    }
    return count - 4;
  }
  return 0;
}
