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

// Only a complete comparison has an unambiguous place for every judgement. Keep the order of first
// appearance on both axes, even when the writer goes back and forth between options.
function ratingGrid(items) {
  const options = new Set();
  const dimensions = new Map();
  for (const item of items) {
    const parts = item.name.split(/[:：]/).map((s) => s.trim());
    const [option, dimension] = parts;
    if (parts.length !== 2 || !option || !dimension || dimension.startsWith("//")) return null;
    options.add(option);
    if (!dimensions.has(dimension)) dimensions.set(dimension, new Map());
    const row = dimensions.get(dimension);
    if (row.has(option)) return null;
    row.set(option, item);
  }
  if (options.size < 2 || dimensions.size < 2 || items.length !== options.size * dimensions.size) return null;
  const names = [...options];
  return { options: names, rows: [...dimensions].map(([dimension, row]) => ({ dimension, ratings: names.map((name) => row.get(name)) })) };
}

export function parseRatings(source) {
  const card = rows(source, 1, 12, (line) => {
    const fields = columns(line);
    const [name, level, reason] = fields;
    const percent = levels.get(level);
    if (!name || !percent || fields.length > 3 || reason === "") return null;
    return { name, level, reason, percent };
  });
  return card && { items: card.items, grid: ratingGrid(card.items), note: card.note || "这是 Agent 的看法" };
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

/** A card replaces four elements for code. A failed card keeps them and adds a wrapper and note. */
export function extraCardElements(kind, source) {
  if (kind === "ratings") {
    const card = parseRatings(source);
    if (!card) return 2;
    const { items, grid } = card;
    const reasons = items.filter((item) => item.reason).length;
    // The table adds a scrolling frame, header and row labels, but each judgement needs only a cell and its bar.
    const count = grid ? 8 + grid.options.length + 2 * grid.rows.length + 3 * items.length : 3 + 6 * items.length;
    return count + reasons - 4;
  }
  if (kind === "layers") {
    const card = parseLayers(source);
    if (!card) return 2;
    let count = 2 + Number(Boolean(card.note));
    for (const { boxes } of card.layers) {
      count += 2;
      for (const { line, chips } of boxes) count += 2 + Number(Boolean(line)) + (chips.length ? 1 + chips.length : 0);
    }
    return count - 4;
  }
  return 0;
}
