// The colours of src/styles.css in one theme, computed from the stylesheet itself (no CSS engine runs in jsdom): the tokens of `:root`,
// and for the dark theme those of `:root[data-theme="dark"]` over them; a selector's background; the page's gradient at its stops; WCAG
// contrast. tests/contrast.test.js holds the pairs; the same functions print the table of the dark-mode report.
import { parseCss, read, rulesFor } from "./css-rules.js";

export const rules = parseCss(read("src/styles.css"));
export const plain = (selector, condition = null) => Object.assign({}, ...rulesFor(rules, selector, condition).map((r) => r.decl));

const LIGHT = plain(":root");
export const THEME_TOKENS = { light: LIGHT, dark: { ...LIGHT, ...plain(':root[data-theme="dark"]') } };

const channel = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
export const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** `top` painted over the opaque `under`. */
export const over = (top, under) => {
  const [r, g, b, a] = top;
  return [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a), 1];
};
/** `colour` at `share` (0..1) over nothing: `color-mix(in srgb, colour share, transparent)`. */
export const mix = (colour, share) => [colour[0], colour[1], colour[2], colour[3] * share];
export const hexOf = ([r, g, b]) => `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

/** The colours of one theme (`light` or `dark`). */
export function theme(name) {
  const tokens = THEME_TOKENS[name];
  const expand = (text) =>
    String(text).replace(/var\((--[\w-]+)\)/g, (_, token) => {
      if (!(token in tokens)) throw new Error(`no token ${token} in the ${name} theme`);
      return expand(tokens[token]);
    });
  /** A colour of the stylesheet as [r, g, b, a]: #rgb, #rrggbb, #rrggbbaa, rgb(a)(), or anything holding var(--token). */
  const colour = (text) => {
    const value = expand(text).trim();
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
    if (hex) {
      const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
      return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1);
    }
    const rgba = /^rgba?\(([^)]+)\)$/.exec(value);
    if (rgba) {
      const [r, g, b, a = "1"] = rgba[1].split(",").map((s) => s.trim());
      return [Number(r), Number(g), Number(b), Number(a)];
    }
    throw new Error(`not a colour: ${value}`);
  };
  const token = (name) => colour(`var(${name})`);
  /** The colour a selector's own `background` paints (its first colour). */
  const bg = (selector, condition = null) => {
    const decl = plain(selector, condition);
    const found = /(#[0-9a-f]{3,8}\b|rgba?\((?:[^()]|\([^()]*\))+\)|var\(--[\w-]+\))/i.exec(decl.background ?? decl["background-color"] ?? "");
    if (!found) throw new Error(`no background on ${selector}`);
    return colour(found[1]);
  };
  // The page: the flat tone, the linear gradient's stops, and each radial stop at its strongest (its centre) over each of those.
  const body = plain("body");
  const base = colour(body["background-color"]);
  const stops = (expand(body["background-image"]).match(/(#[0-9a-f]{6}|rgba\([^)]+\))/gi) ?? []).map(colour);
  const linear = stops.filter((c) => c[3] === 1);
  const radial = stops.filter((c) => c[3] < 1);
  const pages = [base, ...linear, ...radial.flatMap((r) => [base, ...linear].map((under) => over(r, under)))];
  /** The point of the page closest to the muted ink: where text has the least contrast (the darkest in light, the lightest in dark). */
  const ground = pages.reduce((worst, c) => (ratio(token("--ink-3"), c) < ratio(token("--ink-3"), worst) ? c : worst));
  return { name, tokens, colour, token, bg, pages, ground };
}

/**
 * Every text token on the backgrounds it is drawn on (4.5:1), and the marks that must be seen (3:1: the keyboard's ring, the purple's
 * fills and edges): one table, both themes. `pairs(t)` gives [what, ink, ground, needed]; tests/contrast.test.js holds them.
 */
export function pairs(t) {
  const { bg, token, ground } = t;
  const bubble = over(bg(".bubble"), ground);
  const list = over(bg(".list-col"), ground);
  const solid = token("--surface-solid");
  const card = over(bg(".card"), ground);
  const pre = over(bg(".md pre"), bubble);
  const code = over(bg(".md code"), bubble);
  const mine = bg(".msg.mine .bubble");
  const field = over(bg(".field input"), over(bg(".form-card"), ground));
  const composer = over(bg(".composer-field"), ground);
  const whisper = over(bg(".whisper"), ground);
  const mention = over(mix(token("--purple"), 0.14), bubble);
  const mentionSelf = over(mix(token("--purple"), 0.28), bubble);
  const TEXT = 4.5;
  const MARK = 3;
  return [
    ["正文 --ink · 页面最亮/最暗处", "--ink", ground, TEXT],
    ["正文 --ink · 别人的气泡", "--ink", bubble, TEXT],
    ["正文 --ink · 我的气泡", "--ink", mine, TEXT],
    ["正文 --ink · 卡片", "--ink", card, TEXT],
    ["正文 --ink · 对话框 / 弹出菜单", "--ink", solid, TEXT],
    ["正文 --ink · 输入框", "--ink", field, TEXT],
    ["正文 --ink · 输入栏", "--ink", composer, TEXT],
    ["正文 --ink · 代码块", "--ink", pre, TEXT],
    ["正文 --ink · 行内代码", "--ink", code, TEXT],
    ["次要文字 --ink-2 · 页面", "--ink-2", ground, TEXT],
    ["次要文字 --ink-2 · 我的气泡（引用）", "--ink-2", mine, TEXT],
    ["次要文字 --ink-2 · 列表栏", "--ink-2", list, TEXT],
    ["弱文字 --ink-3 · 对话框", "--ink-3", solid, TEXT],
    ["弱文字 --ink-3 · 代码块（注释）", "--ink-3", pre, TEXT],
    ["强调文字 --purple-dark · 页面", "--purple-dark", ground, TEXT],
    ["强调文字 --purple-dark · 别人的气泡（链接）", "--purple-dark", bubble, TEXT],
    ["强调文字 --purple-dark · 选中的标签 --purple-soft", "--purple-dark", token("--purple-soft"), TEXT],
    ["强调文字 --purple-dark · 选中的栏目 --purple-tint", "--purple-dark", over(token("--purple-tint"), list), TEXT],
    ["强调文字 --purple-dark · 提到（@）", "--purple-dark", mention, TEXT],
    ["强调文字 --purple-dark · 提到我（@）", "--purple-dark", mentionSelf, TEXT],
    ["强调文字 --purple-dark · 代码块（关键字）", "--purple-dark", pre, TEXT],
    ["强调文字 --purple-dark · 头像底色（首字）", "--purple-dark", token("--avatar-bg"), TEXT],
    ["小号紫字 --purple-text · 悄悄话", "--purple-text", whisper, TEXT],
    ["标签字 --tag-ink · --pending-bg", "--tag-ink", token("--pending-bg"), TEXT],
    ["进行中 --pending · --pending-bg", "--pending", token("--pending-bg"), TEXT],
    ["代码块（标题）--pending", "--pending", pre, TEXT],
    ["成功 --ok · --ok-bg", "--ok", token("--ok-bg"), TEXT],
    ["成功提示字 --ok-ink · --ok-bg", "--ok-ink", token("--ok-bg"), TEXT],
    ["代码块（字符串）--ok", "--ok", pre, TEXT],
    ["提醒 --warn · --warn-bg", "--warn", token("--warn-bg"), TEXT],
    ["提醒字 --warn-ink · --warn-bg", "--warn-ink", token("--warn-bg"), TEXT],
    ["代码块（数字）--warn", "--warn", pre, TEXT],
    ["错误 --danger · 页面最亮/最暗处", "--danger", ground, TEXT],
    ["错误 --danger · 对话框", "--danger", solid, TEXT],
    ["代码块（删除）--danger", "--danger", pre, TEXT],
    ["退出登录 --danger-row · 列表栏", "--danger-row", list, TEXT],
    ["按钮字 --on-accent · --purple", "--on-accent", token("--purple"), TEXT],
    ["按钮字 --on-accent · --accent-hover", "--on-accent", token("--accent-hover"), TEXT],
    ["角标字 --on-accent · --badge-bg", "--on-accent", token("--badge-bg"), TEXT],
    ["实心标签字 --on-accent · --tag-solid-bg", "--on-accent", token("--tag-solid-bg"), TEXT],
    ["提示条 --toast-ink · --toast-bg", "--toast-ink", token("--toast-bg"), TEXT],
    ["待填 --todo-ink · --todo-bg", "--todo-ink", token("--todo-bg"), TEXT],
    ["焦点环 --focus · 页面", "--focus", ground, MARK],
    ["焦点环 --focus · 对话框", "--focus", solid, MARK],
    ["焦点环 --focus · 别人的气泡", "--focus", bubble, MARK],
    ["紫色填充 --purple · 页面", "--purple", ground, MARK],
    ["紫色填充 --purple · 卡片（图标）", "--purple", card, MARK],
  ];
}
