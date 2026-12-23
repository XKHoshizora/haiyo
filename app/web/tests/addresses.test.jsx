// @vitest-environment jsdom
// Web addresses a text writes out (app/shared/addresses.mjs), with `https://` before them or not: in a person's message
// (ui/MentionText.jsx) and in an Agent's reply (ui/markdownPipeline.js, ui/Markdown.jsx) they can be tapped, as in WeChat;
// a file's name, a version and a name in code cannot.
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { writtenAddresses } from "../../shared/addresses.mjs";
import { AgentText } from "../src/ui/AgentText.jsx";
import { CitesContext } from "../src/ui/cites.jsx";
import { TextWithDiagrams } from "../src/ui/DiagramBlock.jsx";
import { settle, useWorkers } from "./markdown-worker.js";

afterEach(() => {
  cleanup();
  useWorkers();
});

/** Where an address ends, one table for the page and for the service that decides which links open (tests/given.test.ts there). */
const TABLE = JSON.parse(readFileSync("../shared/written-address-cases.json", "utf8"));
const read = (text) => writtenAddresses(text).map((a) => [text.slice(a.at, a.at + a.length), a.href]);
const links = (root) => [...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);

describe("what is an address", () => {
  it.each([
    ["看 example.org/books，很好", "example.org/books", "http://example.org/books"],
    ["去example.org看看", "example.org", "http://example.org/"],
    ["去www.example.org看看", "www.example.org", "http://www.example.org/"],
    ["（www.example.org）", "www.example.org", "http://www.example.org/"],
    ["Docs.Python.org/3/library/re.html#re.sub.", "Docs.Python.org/3/library/re.html#re.sub", "http://docs.python.org/3/library/re.html#re.sub"],
    ["(example.co.jp/a_(b))", "example.co.jp/a_(b)", "http://example.co.jp/a_(b)"],
    ["example.com:8080/x?a=1&b=2!", "example.com:8080/x?a=1&b=2", "http://example.com:8080/x?a=1&b=2"],
    ["t.me/haiyo", "t.me/haiyo", "http://t.me/haiyo"],
    ["https://a.example/b，再看", "https://a.example/b", "https://a.example/b"],
    ["http://localhost:3000/x", "http://localhost:3000/x", "http://localhost:3000/x"],
  ])("%s", (text, shown, href) => expect(read(text)).toEqual([[shown, href]]));

  it.each([
    "report.md", "index.ts", "src/index.ts", "main.cc", "build.sh", "index.com.ts", "1.2.3", "v1.2.3", "3.14", "Node.js", "logger.info", "java.io", "window.top",
    "Safari.app", "com.example.app", "`example.org`", "me@example.org", "first.last@example.org", "@example.org", "docs/example.org", "C:\\example.com",
    "example.org-x", "example.com:99999", "a.example/menu", "https://me:secret@example.org/", "ftp://example.org/x", "https://", "e.g.", "www.", "",
  ])("not %s", (text) => expect(read(text)).toEqual([]));

  it.each(TABLE.written)("it ends before the Chinese, Japanese or Korean that touches it: $text", ({ text, links: wanted }) => expect(read(text)).toEqual(wanted));

  it("a text made to be slow is read in no time", () => {
    const started = performance.now();
    for (const piece of ["a.", "a-", "example.org/", "www.", "https://", "example.com(", "https://a，", "www.a，", "例", "https://a.example/?"]) writtenAddresses(piece.repeat(50000));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a person's message", () => {
  it("its addresses open in a new tab, the words as they were typed", () => {
    const text = "书单在example.org/books，也看 https://a.example/b。\n附件是 report.md";
    const { container } = render(<TextWithDiagrams text={text} mentions={[]} />);
    expect(container.textContent).toBe(text);
    expect(links(container)).toEqual([["example.org/books", "http://example.org/books"], ["https://a.example/b", "https://a.example/b"]]);
    for (const a of container.querySelectorAll("a")) expect([a.target, a.rel, a.dir]).toEqual(["_blank", "noopener noreferrer nofollow", "ltr"]);
  });

  it.each(TABLE.written)("the same addresses, the words untouched: $text", ({ text, links: wanted }) => {
    const { container } = render(<TextWithDiagrams text={text} mentions={[]} />);
    expect(container.textContent).toBe(text);
    expect(links(container)).toEqual(wanted);
  });

  it("an address whose host is spelled with look-alikes is not a link: no host stands beside it to tell, as in a reply", () => {
    for (const text of ["https://ехаmple.org/login", "https://ехаmple.org/xn--mple-43d3a6i.org"]) {
      const { container } = render(<TextWithDiagrams text={text} mentions={[]} />);
      expect([container.textContent, links(container)]).toEqual([text, []]);
      cleanup();
    }
  });

  it("beside a mention too, which stays a tag", () => {
    const { container } = render(<TextWithDiagrams text="@小安 看 example.org" mentions={[{ id: "00000000-0000-4000-8000-0000000000a2", start: 0, length: 3 }]} />);
    expect(container.querySelector(".mention [aria-hidden]").textContent).toBe("@小安");
    expect(links(container)).toEqual([["example.org", "http://example.org/"]]);
  });
});

describe("an Agent's reply", () => {
  async function reply(text, cites = null) {
    const { container } = render(
      <CitesContext.Provider value={cites}>
        <AgentText text={text} />
      </CitesContext.Provider>,
    );
    await settle();
    return container;
  }

  it("an address without a scheme is a link followed by its host, as one with a scheme is", async () => {
    const shown = await reply("书单在example.org/books，**www.example.org** 也有");
    expect(links(shown)).toEqual([["example.org/books", "http://example.org/books"], ["www.example.org", "http://www.example.org/"]]);
    expect(shown.textContent).toBe("书单在example.org/books (example.org)，www.example.org (example.org) 也有");
  });

  it("the Chinese right after an address is no part of it, and goes on as it was written", async () => {
    const shown = await reply("看 https://example.org/books，很好\n下一行 www.example.org的首页");
    expect(links(shown)).toEqual([["https://example.org/books", "https://example.org/books"], ["www.example.org", "http://www.example.org/"]]);
    expect(shown.textContent).toBe("看 https://example.org/books (example.org)，很好下一行 www.example.org (example.org)的首页");
  });

  it.each([...TABLE.written.map((c) => ({ text: c.text, opens: c.links.map((l) => l[1]) })), ...TABLE.markdown])("opens what the table says: $text", async ({ text, opens }) => {
    expect(links(await reply(text)).map((l) => l[1])).toEqual(opens);
    cleanup();
    // The run was given those very addresses: every link stays one, so the page has asked for the same ones.
    expect(links(await reply(text, { cites: [], onJump: null, plainLinks: true, givenLinks: opens })).map((l) => l[1])).toEqual(opens);
  });

  it("not in code, not a file's name, not the text of a link, not the beginning of an address that goes on", async () => {
    const shown = await reply("`example.org` report.md [example.org](https://a.example/) example.com/?to=https://b.example/\n\n```\nexample.org\n```");
    expect(links(shown)).toEqual([["example.org", "https://a.example/"], ["https://b.example/", "https://b.example/"]]);
  });

  it("with somebody else's text in sight it opens only when the run was given it; any other is shown once, as it was written", async () => {
    const shown = await reply("看 example.org/books 和 example.org/?d=7046", { cites: [], onJump: null, plainLinks: true, givenLinks: ["http://example.org/books"] });
    expect(links(shown)).toEqual([["example.org/books", "http://example.org/books"]]);
    expect(shown.textContent).toBe("看 example.org/books (example.org) 和 example.org/?d=7046");
    expect(shown.querySelectorAll(".md-host")).toHaveLength(1);
  });
});
