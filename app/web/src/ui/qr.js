// A QR code from a text (ISO/IEC 18004), as much of it as the links of this site need: the bytes of the text (UTF-8), error correction level M,
// the smallest of versions 1 to 10 that holds them (at most 213 bytes). Written from the standard, no library: proven module for module against
// the encoder in the back office's component library, of whose matrices tests/qr.test.js keeps a few.

/** The quiet zone: the light modules a scanner needs on every side of a code. */
export const QR_QUIET = 4;

/** Versions 1–10 at level M: all codewords, those of error correction in each block, the blocks (the standard's table 9), and where alignment patterns are centred (annex E). */
const VERSIONS = [
  [26, 10, 1, []],
  [44, 16, 1, [6, 18]],
  [70, 26, 1, [6, 22]],
  [100, 18, 2, [6, 26]],
  [134, 24, 2, [6, 30]],
  [172, 16, 4, [6, 34]],
  [196, 18, 4, [6, 22, 38]],
  [242, 22, 4, [6, 24, 42]],
  [292, 22, 5, [6, 26, 46]],
  [346, 26, 5, [6, 28, 50]],
].map(([total, ecc, blocks, centres], i) => ({ version: i + 1, size: 21 + 4 * i, data: total - ecc * blocks, ecc, blocks, centres }));

/** The bits before the text: byte mode (4), and how many bytes follow (8 up to version 9, then 16). */
const headOf = ({ version }) => 4 + (version < 10 ? 8 : 16);

// ───────── the codewords

/** The text as the version's data codewords: the head, the bytes, up to four zero bits, then the two padding bytes in turn. */
function dataOf(bytes, of) {
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, headOf(of) - 4);
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, of.data * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((word, bit) => word * 2 + bit, 0));
  for (let pad = 0xec; words.length < of.data; pad ^= 0xec ^ 0x11) words.push(pad);
  return words;
}

// The field of 256 elements the error correction reckons in (x⁸ + x⁴ + x³ + x² + 1): the powers of 2, and back.
const POWER = new Uint8Array(255);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
  POWER[i] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const times = (a, b) => (a === 0 || b === 0 ? 0 : POWER[(LOG[a] + LOG[b]) % 255]);

/** The Reed–Solomon codewords of a block: what is left of it divided by (x − 2⁰)(x − 2¹)…, `length` factors. */
function eccOf(block, length) {
  let divisor = [1];
  for (let i = 0; i < length; i += 1) divisor = [...divisor, 0].map((c, k) => c ^ (k > 0 ? times(divisor[k - 1], POWER[i]) : 0));
  const left = [...block, ...Array(length).fill(0)];
  for (let i = 0; i < block.length; i += 1) {
    const factor = left[i];
    divisor.forEach((c, k) => {
      left[i + k] ^= times(c, factor);
    });
  }
  return left.slice(block.length);
}

/** All codewords in the order they are drawn: the blocks' data, one of each in turn (the last blocks may hold one more), then their error correction likewise. */
function codewordsOf(data, { ecc, blocks }) {
  const short = Math.floor(data.length / blocks);
  const longer = blocks - (data.length % blocks);
  const parts = Array.from({ length: blocks }, (_, b) => {
    const from = b * short + Math.max(0, b - longer);
    return data.slice(from, from + short + (b >= longer ? 1 : 0));
  });
  const inTurn = (lists) => Array.from({ length: Math.max(...lists.map((l) => l.length)) }, (_, i) => lists.filter((l) => i < l.length).map((l) => l[i])).flat();
  return [...inTurn(parts), ...inTurn(parts.map((part) => eccOf(part, ecc)))];
}

// ───────── the drawing (`cells[row][column]`: 1 dark, 0 light, null while nothing is there)

/** `value` with its check bits after it (BCH): what is left of it divided by `divisor`, which is one bit longer than those. */
function checked(value, divisor) {
  const bits = divisor.toString(2).length - 1;
  let left = value << bits;
  for (let at = left.toString(2).length; at > bits; at = left.toString(2).length) left ^= divisor << (at - bits - 1);
  return (value << bits) | left;
}

/** What is the same whatever the text: the finders with their light edge, the timing lines, the alignment patterns, the version (7 and up). */
function frameOf({ version, size, centres }) {
  const cells = Array.from({ length: size }, () => Array(size).fill(null));
  const square = (row, column, reach, dark) => {
    for (let y = -reach; y <= reach; y += 1) {
      for (let x = -reach; x <= reach; x += 1) {
        if (cells[row + y]?.[column + x] !== undefined) cells[row + y][column + x] = dark(Math.max(Math.abs(x), Math.abs(y))) ? 1 : 0;
      }
    }
  };
  for (let i = 0; i < size; i += 1) cells[6][i] = cells[i][6] = 1 - (i % 2);
  const end = size - 4;
  for (const [row, column] of [[3, 3], [3, end], [end, 3]]) square(row, column, 4, (ring) => ring !== 2 && ring !== 4);
  for (const row of centres) {
    for (const column of centres) {
      const atFinder = (row === 6 && column === 6) || (row === 6 && column === size - 7) || (row === size - 7 && column === 6);
      if (!atFinder) square(row, column, 2, (ring) => ring !== 1);
    }
  }
  if (version >= 7) {
    const bits = checked(version, 0x1f25);
    for (let i = 0; i < 18; i += 1) {
      const [near, far] = [Math.floor(i / 3), size - 11 + (i % 3)];
      cells[near][far] = cells[far][near] = (bits >> i) & 1;
    }
  }
  return cells;
}

/** Writes the format (level M, `mask`) beside the finders, twice, and the one module that is always dark. */
function putFormat(cells, mask) {
  const size = cells.length;
  const bits = checked(mask, 0x537) ^ 0x5412; // (level M is the two bits 00 before the mask's three)
  for (let i = 0; i < 15; i += 1) {
    const bit = (bits >> i) & 1;
    // Down the column beside the upper left finder and along the row under it, over the timing lines …
    if (i < 8) cells[i < 6 ? i : i + 1][8] = bit;
    else cells[8][i === 8 ? 7 : 14 - i] = bit;
    // … and under the upper right finder, then beside the lower left one.
    if (i < 8) cells[8][size - 1 - i] = bit;
    else cells[size - 15 + i][8] = bit;
  }
  cells[size - 8][8] = 1;
}

/** The free modules in the order the bits take them: pairs of columns from the right, up and down in turn, the timing column left out. */
function pathOf(cells) {
  const size = cells.length;
  const path = [];
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const row = up ? size - 1 - step : step;
      for (const column of [right, right - 1]) if (cells[row][column] === null) path.push([row, column]);
    }
    up = !up;
  }
  return path;
}

/** Whether each of the eight masks turns the module at (row, column). */
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/**
 * How hard one line (a row or a column) is to read: 3 for five modules of one colour and 1 for each more; 40 for each dark-light-dark-light-dark
 * of 1:1:3:1:1, which looks like a finder, with four times as much light before it, and again with as much after it. (Beyond the edge is the quiet zone:
 * light. Light on the other side that is narrower than the pattern's own lines makes it none: the standard does not say, the encoder compared with does.)
 */
function lineScore(line) {
  const runs = [0];
  let colour = 0;
  for (const cell of line) {
    if (cell !== colour) runs.push(0);
    colour = cell;
    runs[runs.length - 1] += 1;
  }
  let score = runs.reduce((sum, n) => sum + (n >= 5 ? n - 2 : 0), 0);
  if (colour === 1) runs.push(0);
  runs[0] = runs[runs.length - 1] = Infinity;
  for (let i = 1; i + 5 < runs.length; i += 2) {
    const n = runs[i];
    if (runs[i + 1] !== n || runs[i + 2] !== 3 * n || runs[i + 3] !== n || runs[i + 4] !== n) continue;
    const [before, after] = [runs[i - 1], runs[i + 5]];
    if (before >= 4 * n && after >= n) score += 40;
    if (after >= 4 * n && before >= n) score += 40;
  }
  return score;
}

/** The standard's score of a whole symbol, the lower the better: its lines, every 2×2 of one colour (3), and each 5% the dark ones are away from half (10). */
function scoreOf(cells) {
  const size = cells.length;
  let score = 0;
  let dark = 0;
  for (let i = 0; i < size; i += 1) {
    score += lineScore(cells[i]) + lineScore(cells.map((row) => row[i]));
    for (let k = 0; k < size; k += 1) {
      dark += cells[i][k];
      if (i > 0 && k > 0 && cells[i][k] === cells[i - 1][k] && cells[i][k] === cells[i][k - 1] && cells[i][k] === cells[i - 1][k - 1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((dark * 20) / (size * size) - 10));
}

/** The QR code of `text`: rows of modules, 1 dark and 0 light, without the quiet zone (`QR_QUIET`). Throws a RangeError for a text over 213 bytes. */
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const of = VERSIONS.find((v) => headOf(v) + bytes.length * 8 <= v.data * 8);
  if (!of) throw new RangeError("qr: the text is too long");
  const words = codewordsOf(dataOf(bytes, of), of);
  const frame = frameOf(of);
  putFormat(frame, 0); // (its place is taken; the bits are written with each mask)
  const path = pathOf(frame);
  let best = null;
  MASKS.forEach((turns, mask) => {
    const cells = frame.map((row) => [...row]);
    putFormat(cells, mask);
    // (Some versions have a few modules more than bits: those are 0, and masked like the rest.)
    path.forEach(([r, c], i) => {
      cells[r][c] = (((words[i >> 3] ?? 0) >> (7 - (i & 7))) & 1) ^ (turns(r, c) ? 1 : 0);
    });
    const score = scoreOf(cells);
    if (best === null || score < best.score) best = { score, cells };
  });
  return best.cells;
}

/** The dark modules as runs along the rows, `{x, y, width}` in modules: what a drawing fills. */
export const darkRuns = (matrix) =>
  matrix.flatMap((row, y) => {
    const runs = [];
    row.forEach((cell, x) => {
      if (!cell) return;
      if (row[x - 1]) runs.at(-1).width += 1;
      else runs.push({ x, y, width: 1 });
    });
    return runs;
  });
