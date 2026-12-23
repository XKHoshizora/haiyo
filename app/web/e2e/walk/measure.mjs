// Runs in the page (`page.evaluate(measure, { touch })`): what on this screen a finger, an eye or a screen reader would trip over —
// controls too small to press, without a name, text cut off without a sign of it, text too faint for its ground, fields iOS zooms into,
// a page wider than its window. A help for whoever looks at the pictures, not a verdict: a finding here is looked at before it is believed.
export function measure({ touch }) {
  const shown = (el) => {
    if (!el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const on = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    return hit !== null && (el.contains(hit) || Boolean(hit.closest("label")?.contains(el)));
  };
  const nameOf = (el) => {
    const by = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    const alts = [...el.querySelectorAll("img[alt], [aria-label]")].map((x) => x.getAttribute("alt") ?? x.getAttribute("aria-label")).join(" ");
    const label = el.labels ? [...el.labels].map((l) => l.textContent).join(" ") : "";
    return (el.getAttribute("aria-label") || by || label || el.textContent || alts || el.getAttribute("title") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim();
  };
  const what = (el) => `${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""} 「${nameOf(el).slice(0, 24)}」`;
  const out = { sideways: document.documentElement.scrollWidth - innerWidth, small: [], unnamed: [], cut: [], faint: [], under16: [] };

  const controls = [...document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=radio], [role=tab], [role=option], [role=switch], summary")].filter(shown);
  for (const el of controls) {
    if (el.type === "file") continue;
    if (!nameOf(el)) out.unnamed.push(what(el));
    if (!touch) continue;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (!on(el, cx, cy)) continue; // (covered by something: a dialog over the page)
    // The finger's place, not the box's: a label, a padding or a pseudo-element may make it bigger than what is drawn.
    const reach = (dx, dy) => {
      let far = 0;
      for (let d = 1; d <= 48; d += 1) {
        const x = cx + dx * d;
        const y = cy + dy * d;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return 48;
        if (!on(el, x, y)) break;
        far = d;
      }
      return far;
    };
    // (What is drawn does not count by itself: something may cut it off, or lie over its edge.)
    const w = reach(-1, 0) + reach(1, 0) + 1;
    const h = reach(0, -1) + reach(0, 1) + 1;
    const inText = el.tagName === "A" && getComputedStyle(el).display === "inline";
    // (44 is a finger's; a pixel is lost where an edge falls inside one.)
    if (!inText && (w < 43 || h < 43)) out.small.push(`${what(el)} ${Math.round(w)}×${Math.round(h)}`);
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !["checkbox", "radio", "range", "color"].includes(el.type) && parseFloat(getComputedStyle(el).fontSize) < 16) out.under16.push(what(el));
  }

  const rgba = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (m) {
      const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [r, g, b, a];
    }
    const s = /color\(srgb ([^)]+)\)/.exec(c);
    if (!s) return null;
    const [r, g, b, a = 1] = s[1].split(/[\s/]+/).filter(Boolean).map(Number);
    return [r * 255, g * 255, b * 255, a];
  };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
  const light = (c) => {
    const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  while (walker.nextNode()) {
    const el = walker.currentNode.parentElement;
    const text = walker.currentNode.textContent.trim();
    if (!text || !el || seen.has(el) || !shown(el) || /^(SCRIPT|STYLE)$/.test(el.tagName)) continue;
    seen.add(el);
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || style.clip !== "auto" || style.clipPath !== "none") continue;
    if (el.scrollWidth > el.clientWidth + 1 && /hidden|clip/.test(style.overflowX) && style.textOverflow !== "ellipsis" && el.clientWidth > 0) out.cut.push(`${what(el)}: ${text.slice(0, 30)}`);
    // Contrast against the grounds under it (a picture or a gradient under it is left to the eye).
    const stack = [];
    let node = el;
    let opaque = null;
    let picture = false;
    let faded = 1;
    while (node) {
      const s = getComputedStyle(node);
      faded *= Number(s.opacity);
      if (s.backgroundImage !== "none") picture = true;
      const c = rgba(s.backgroundColor);
      if (c && c[3] > 0) {
        if (c[3] >= 1) {
          opaque = c;
          break;
        }
        stack.push(c);
      }
      node = node.parentElement;
    }
    if (picture) continue;
    let ground = (opaque ?? rgba(getComputedStyle(document.documentElement).backgroundColor) ?? [255, 255, 255]).slice(0, 3);
    for (const c of stack.reverse()) ground = over(c, ground);
    const ink = rgba(style.color);
    if (!ink) continue;
    const said = over([ink[0], ink[1], ink[2], ink[3] * faded], ground);
    const [a, b] = [light(said), light(ground)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    const big = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.6 && Number(style.fontWeight) >= 700);
    const off = el.closest("[disabled], [aria-disabled=true]");
    if (!off && ratio < (big ? 3 : 4.5) - 0.05) out.faint.push(`${ratio.toFixed(1)} ${what(el)}: ${text.slice(0, 20)}`);
  }
  return out;
}
