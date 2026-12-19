// A display fence is a whole block. Only the streaming view asks for the unfinished one (end and close are null).
// Offsets refer to the original text so the web can draw its source and the service can move mentions in quotes.
const labels = { ratings: "[评分]", layers: "[分层图]", mermaid: "[图]", svg: "[图]" };
export const DIAGRAM_KINDS = Object.freeze(Object.keys(labels));

export function* displayFences(text, { includeOpen = false } = {}) {
  if (typeof text !== "string" || (!text.includes("```") && !text.includes("~~~"))) return;
  let open = null;
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 ? text.length : newline;
    const end = text[stop - 1] === "\r" ? stop - 1 : stop;
    const line = text.slice(start, end);
    if (!open) {
      const found = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (found && !(found[2][0] === "`" && found[3].includes("`"))) {
        const kind = found[3].trim().split(/\s+/, 1)[0].toLowerCase();
        open = { start, body: stop + 1, indent: found[1].length, marker: found[2], kind };
      }
    } else {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closing && closing[1].startsWith(open.marker)) {
        if (DIAGRAM_KINDS.includes(open.kind)) yield { ...open, close: start, end, label: labels[open.kind] };
        open = null;
      }
    }
    start = stop + 1;
  }
  if (includeOpen && open && DIAGRAM_KINDS.includes(open.kind)) yield { ...open, close: null, end: null, label: labels[open.kind] };
}

/** Keep every character outside a closed fence. Quotes also need the ranges that survived the substitution. */
export function displayPreview(text, mentions = []) {
  let at = 0;
  let out = "";
  const moved = [];
  function plain(end) {
    for (const m of mentions) {
      if (m.start >= at && m.start + m.length <= end) moved.push({ ...m, start: out.length + m.start - at });
    }
    out += text.slice(at, end);
  }
  for (const { start, end, label } of displayFences(text)) {
    plain(start);
    out += label;
    at = end;
  }
  if (!at) return { text, mentions };
  plain(text.length);
  return { text: out, mentions: moved };
}
