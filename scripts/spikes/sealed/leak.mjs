// What a blind index gives away to somebody who holds the database and no key: how many of its hashes can be named by counting alone.
//   From app/service: node ../../scripts/spikes/sealed/leak.mjs        (no database is touched)
// The reader of the stolen table counts in how many messages each hash stands, and lays that list beside one made from text of the same
// kind that is nobody's secret (here: other messages of the same generator; for them, any chat corpus). The commonest hash is taken for the
// commonest piece, and so on. This is the plainest attack; pieces that stand together would name more. Synthetic text on both sides.
import { piecesOf, textOf } from "./lib.mjs";

/** Pieces (or hashes: one stands for the other) by the number of messages they are in, the commonest first. */
function ranked(texts) {
  const count = new Map();
  for (const t of texts) for (const p of new Set(piecesOf(t))) count.set(p, (count.get(p) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}
const texts = (from, n) => Array.from({ length: n }, (_, i) => textOf(from + i));

const known = ranked(texts(10_000_000, 60_000)).map(([p]) => p);
function attack(label, stolen) {
  const seen = ranked(stolen);
  // A hash is named rightly when the piece at its own place in the public list is the piece it stands for; "nearly": within three places.
  const place = new Map(known.map((p, i) => [p, i]));
  const line = [20, 100, 500, 2000].map((n) => {
    const top = seen.slice(0, n);
    const exact = top.filter(([p], i) => known[i] === p).length;
    const near = top.filter(([p], i) => Math.abs((place.get(p) ?? Infinity) - i) <= 3).length;
    return `${Math.round((100 * exact) / top.length)}% / ${Math.round((100 * near) / top.length)}%`.padStart(14);
  });
  console.log(`${label.padEnd(44)}${line.join("")}`);
}
console.log(`${"hashes named rightly / within three places".padEnd(44)}${["of the top 20", "of 100", "of 500", "of 2,000"].map((t) => t.padStart(14)).join("")}`);
attack("one key for the site, 60,000 messages", texts(0, 60_000));
attack("one key for the site, 5,000 messages", texts(0, 5_000));
attack("a key for each conversation, 250 messages", texts(0, 250));
attack("a key for each conversation, 2,000 messages", texts(0, 2_000));
