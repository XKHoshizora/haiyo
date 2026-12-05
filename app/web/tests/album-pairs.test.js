// The web's album fixtures (tests/albums.js) say what T0 says, without importing it: every stored → wire pair T0's projection produced
// (tests/album-pairs.generated.json, regenerated when T0's projection changes) is replayed through the local rules.
import { describe, expect, it } from "vitest";
import PAIRS from "./album-pairs.generated.json";
import { albumFieldsOf, albumWire, storedFilesProblem, wireAlbumProblem } from "./albums.js";
import { wire } from "./fixtures.js";

describe("tests/albums.js against T0's pairs", () => {
  it("holds pairs and refused bodies at all", () => {
    expect(PAIRS.pairs.length).toBeGreaterThanOrEqual(4);
    expect(PAIRS.refused.length).toBeGreaterThanOrEqual(5);
  });

  it.each(PAIRS.pairs.map((p, i) => [i, p]))("pair %i: the stored body is kept, and projects to T0's wire, byte for byte", (_, { stored, wire: expected }) => {
    expect(storedFilesProblem(stored)).toBeNull();
    expect(JSON.stringify(albumFieldsOf(stored))).toBe(JSON.stringify(expected));
  });

  it.each(PAIRS.pairs.map((p, i) => [i, p]))("pair %i: its full wire passes the shape check", (_, { stored, wire: expected }) => {
    const { text, ...fields } = expected;
    expect(wireAlbumProblem(wire("c", 1, "s", text, fields))).toBeNull();
    expect(albumWire("c", 1, "s", stored)).toEqual(wire("c", 1, "s", text, fields));
  });

  it.each(PAIRS.refused.map((r, i) => [i, r]))("refused %i: refused for T0's reason", (_, { stored, problem }) => {
    expect(storedFilesProblem(stored)).toBe(problem);
  });

  it("the shape check refuses what wireAlbumSchema refuses: a wrong first file, a wrong text, one file, eleven, a bad file", () => {
    const { stored, wire: w } = PAIRS.pairs[1];
    const good = albumWire("c", 1, "s", stored);
    expect(wireAlbumProblem(good)).toBeNull();
    expect(wireAlbumProblem({ ...good, attachment: w.attachments[1] })).toMatch(/first file/);
    expect(wireAlbumProblem({ ...good, text: w.caption })).toMatch(/albumText/);
    expect(wireAlbumProblem({ ...good, caption: undefined })).toMatch(/caption/);
    expect(wireAlbumProblem({ ...good, kind: "text" })).toMatch(/kind/);
    expect(wireAlbumProblem({ ...good, attachments: w.attachments.slice(0, 1) })).toMatch(/2 to 10/);
    expect(wireAlbumProblem({ ...good, attachments: PAIRS.refused[1].stored.attachments })).toMatch(/2 to 10/);
    expect(wireAlbumProblem({ ...good, attachments: [w.attachments[0], { id: "x", name: "y" }] })).toMatch(/2 to 10/);
  });
});
