import { describe, expect, it } from "vitest";
import { darkRuns, QR_QUIET, qrMatrix } from "../src/ui/qr.js";
import { REFERENCE } from "./qr-reference.js";

/** The modules of a reference row (base64, eight to a byte) as rows of 0 and 1. */
function unpacked(size, packed) {
  const bytes = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (__, x) => (bytes[(y * size + x) >> 3] >> (7 - ((y * size + x) & 7))) & 1));
}
const drawn = (rows) => rows.map((row) => row.map((cell) => (cell ? "#" : ".")).join("")).join("\n");

describe("a QR code drawn from a text", () => {
  it("is another encoder's, module for module: every version from 1 to 10 at both its ends, and texts of more than ASCII", () => {
    expect([...new Set(REFERENCE.map(([, size]) => size))].sort((a, b) => a - b)).toEqual([21, 25, 29, 33, 37, 41, 45, 49, 53, 57]);
    for (const [text, size, packed] of REFERENCE) expect([text, drawn(qrMatrix(text))]).toEqual([text, drawn(unpacked(size, packed))]);
  });

  it("holds 213 bytes, and says so of a longer text rather than draw a code that reads wrong", () => {
    expect(qrMatrix("a".repeat(213))).toHaveLength(57);
    for (const text of ["a".repeat(214), "二".repeat(72)]) expect(() => qrMatrix(text)).toThrow(RangeError);
  });

  it("the runs a drawing fills are its dark modules, each once, and none touches the next", () => {
    const matrix = qrMatrix("https://haiyo.org/u/6a0d4c2e-1b3f-4a5e-9c7d-8e9f0a1b2c3d");
    const filled = matrix.map((row) => row.map(() => 0));
    for (const { x, y, width } of darkRuns(matrix)) {
      for (let i = 0; i < width; i += 1) filled[y][x + i] += 1;
      expect([filled[y][x - 1] ?? 0, matrix[y][x + width] ?? 0]).toEqual([0, 0]);
    }
    expect(filled).toEqual(matrix);
    expect(QR_QUIET).toBe(4);
  });
});
