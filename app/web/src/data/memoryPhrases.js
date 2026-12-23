// The sentences of the memory chip (what the owner reads when their Agent napped or dreamed). A sentence is one of a small
// closed set, picked by a stable hash of the notice's id: the same notice reads the same on every render and device, and
// nothing is random at render time. More sentences are added by adding to a set; `{name}` is the Agent, `{n}` the count.

export const RECORD = [
  ({ name, n }) => `${name}小憩时记下了 ${n} 件事`,
  ({ name, n }) => `${name}歇了一会儿，记住了 ${n} 件事`,
  ({ name, n }) => `${name}趁着小憩，把 ${n} 件事记了下来`,
];
export const TIDY = [({ name }) => `${name}小憩时理了理记忆`];
export const HEARSAY = [({ name, n }) => `${name}小憩时想起听来的 ${n} 件事`];
export const DREAM = [
  ({ name, n }) => `${name}入梦时整理了 ${n} 条记忆`,
  ({ name, n }) => `${name}昨夜入梦，把 ${n} 条记忆理顺了`,
  ({ name, n }) => `${name}在梦里收拾了 ${n} 条记忆`,
];

/** A stable index below `size` for `id` (FNV-1a over its code points). */
export function pickIndex(id, size) {
  let h = 0x811c9dc5;
  for (const ch of String(id)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % size;
}

const startsWith = (prefix) => (line) => line.startsWith(prefix);
const isHearsay = startsWith("听说：");
const isTidy = (line) => line.startsWith("忘掉了：") || line.startsWith("锁进了保险箱：") || line.startsWith("取出来：") || line.startsWith("合并了 ");
const isRecord = (line) => line.startsWith("记住了：") || line.startsWith("改成了：");
/**
 * Whether line `i` of a notice says what a merge joined (`原来：…`, one per note it joined): part of the merge's line, never a change of its
 * own. The notice marks those lines (`sourceLines`); a line's text never says it, for a note's own text may begin with 原来： too.
 */
export const isMergedSource = (system, i) => system.sourceLines?.[i] === true;

/**
 * What I asked for and was not done, a line each: said by the site, under the notice of a review and on a confirmed persona card. `room`:
 * how the room it would have gone to is called.
 */
export function notKeptLine({ why, text }, room) {
  if (why === "secret") return "没有记下：密码、密钥和卡号不会记进笔记";
  if (why === "unsure") return `没有忘掉：「${text}」（没听准是不是要忘掉这条）`;
  if (why === "full") return `没有记下：「${text}」（${room}已经记满了）`;
  return `没有记下：「${text}」（${why === "long" ? "太长了" : "这类内容不会自动记进笔记"}）`;
}
/** What I can do about it by hand, on the page of that room; null: nothing (a secret is refused there too). */
export const notKeptWay = ({ why }) => (why === "secret" ? null : why === "unsure" ? "自己去删掉" : why === "full" ? "去整理一下" : "自己去加上");

/** The same in the closed chip: how many, and whether they were to be written down or forgotten. */
function missed(notKept) {
  const unforgotten = notKept.filter((n) => n.why === "unsure").length;
  if (unforgotten === 0) return `有 ${notKept.length} 件事没记下`;
  return unforgotten === notKept.length ? `有 ${unforgotten} 条记忆没忘掉` : `有 ${notKept.length} 件事没做成`;
}

/**
 * The sentence of an applied notice: `{name, changeId, phase, lines, sourceLines, count, full, notKept}`. `phase` "dream" has its own set; a
 * rest with only hearsay has its own; one of only tidying (forgetting, locking, taking out, merging) or of tidying mixed with records counts
 * only the records. The lines that list what a merge joined (`原来：…`) are not counted, and `count` (the number of lines) without them.
 * What I asked for and was not done is said in it too, by itself when nothing else was.
 */
export function memorySentence({ name, changeId, phase, lines: all, sourceLines, count, full, notKept = [] }) {
  const lines = all.filter((_, i) => !isMergedSource({ sourceLines }, i));
  let n = (Number.isFinite(count) ? count : all.length) - (all.length - lines.length);
  let set;
  if (lines.length === 0 && notKept.length > 0) return `${name}${missed(notKept)}`;
  if (lines.length === 0 && full) return `${name}的记忆宫殿快满了`;
  if (phase === "dream") set = DREAM;
  else if (lines.length > 0 && lines.every(isHearsay)) set = HEARSAY;
  else if (lines.length === 0 || lines.every(isTidy)) set = TIDY;
  else if (lines.some(isTidy) || lines.some(isHearsay)) {
    // Mixed: only the lines that record are counted; with none, it was tidying.
    n = lines.filter(isRecord).length;
    set = n > 0 ? RECORD : TIDY;
  } else set = RECORD;
  const sentence = set[pickIndex(changeId, set.length)]({ name, n });
  return [sentence, ...(notKept.length > 0 ? [missed(notKept)] : []), ...(full ? ["快满了"] : [])].join(" · ");
}
