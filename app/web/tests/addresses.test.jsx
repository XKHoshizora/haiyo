// @vitest-environment jsdom
// Web addresses a text writes out (app/shared/addresses.mjs), with `https://` before them or not: in a person's message
// (ui/MentionText.jsx) and in an Agent's reply (ui/markdownPipeline.js, ui/Markdown.jsx) they can be tapped, as in WeChat;
// a file's name, a version and a name in code cannot.
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { mailOf, writtenAddresses, writtenLinks } from "../../shared/addresses.mjs";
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
/** The table is of the web addresses alone, which the service judges. */
const webLinks = (root) => links(root).filter(([, href]) => !href.startsWith("mailto:"));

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
    "Safari.app", "com.example.app", "ASP.NET", "Co.Ltd", "Thanks.De", "EXAMPLE.COM", "alice.co+notes@example.org", "`example.org`", "me@example.org", "first.last@example.org", "@example.org", "docs/example.org", "C:\\example.com",
    "example.org-x", "example.com:99999", "a.example/menu", "https://me:secret@example.org/", "ftp://example.org/x", "https://", "e.g.", "www.", "",
  ])("not %s", (text) => expect(read(text)).toEqual([]));

  it.each(TABLE.written)("where it ends when Chinese, Japanese or Korean touches it: $text", ({ text, links: wanted }) => expect(read(text)).toEqual(wanted));

  it("a text made to be slow is read in no time", () => {
    const started = performance.now();
    for (const piece of ["a.", "a-", "example.org/", "www.", "https://", "example.com(", "https://a，", "https://a.example/,", "www.a，", "例", "https://a.example/?", "https://a/)", "https://a例", "https://a.com例", ".", "?!.,", ")", "("])
      for (const whole of ["", "https://a.example/", "www.a.example/", "https://"]) writtenAddresses(`${whole}${piece.repeat(10000)}x`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("what is an e-mail address", () => {
  const mails = (text) => writtenLinks(text).filter((a) => a.href.startsWith("mailto:")).map((a) => [text.slice(a.at, a.at + a.length), a.href]);
  it.each([
    ["me@example.org", "me@example.org"],
    ["发到me@example.org就行", "me@example.org"],
    ["邮箱:first.last+tag@mail.example.co.jp。", "first.last+tag@mail.example.co.jp"],
    ["<me_1@example.org>, 或者电话", "me_1@example.org"],
    ["Write to Me@Example.ORG.", "Me@Example.ORG"],
    ["me@example.org?subject=x&body=y", "me@example.org"],
  ])("%s", (text, shown) => expect(mails(text)).toEqual([[shown, `mailto:${shown}`]]));

  it.each([
    "@example.org", "me@", "me@example", "me@例.org", "me@1.2.3", "git@github.com:a/b.git", "a@b@example.org", "o'brien@example.org", "josé@example.org", "sales=jp@example.org", "me@example.org/x", "me@example.org_x",
    "https://me:secret@example.org", "https://me@example.org/", "ftp://me@example.org", "example.org/@me@example.net", "example.com/?to=me@example.org", `${"a".repeat(70)}@example.org`, "\u017fme@example.org",
  ])("not %s", (text) => expect(mails(text)).toEqual([]));

  it("beside web addresses, each in its place", () => {
    const text = "看 example.org/a 或写信 me@example.org，再看 https://b.example/";
    expect(writtenLinks(text).map((a) => text.slice(a.at, a.at + a.length))).toEqual(["example.org/a", "me@example.org", "https://b.example/"]);
  });

  it("a link's target is one plain address and nothing after it", () => {
    expect(mailOf("mailto:me@example.org")).toBe("me@example.org");
    for (const to of ["mailto:me@example.org?subject=x", "mailto:me@example.org,you@example.org", "MAILTO:me@example.org", "mailto:", "me@example.org", "https://example.org", null]) expect(mailOf(to)).toBeNull();
  });

  it("a text made to be slow is read in no time", () => {
    const started = performance.now();
    for (const piece of ["a@", "a@a.", "a@b.co ", "a@b.co https://a.example/ ", "a.", "-", "a'", "@", "https://a@"]) writtenLinks(piece.repeat(20000));
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("a person's message", () => {
  it("an e-mail address in it begins a letter: no new tab, the words as they were typed", () => {
    const { container } = render(<TextWithDiagrams text="写信到 me@example.org，谢谢" mentions={[]} />);
    expect(container.textContent).toBe("写信到 me@example.org，谢谢");
    expect(links(container)).toEqual([["me@example.org", "mailto:me@example.org"]]);
    expect(container.querySelector("a").hasAttribute("target")).toBe(false);
  });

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
    expect(webLinks(container)).toEqual(wanted);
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
    expect(webLinks(await reply(text)).map((l) => l[1])).toEqual(opens);
    cleanup();
    // The run was given those very addresses: every link stays one, so the page has asked for the same ones.
    expect(links(await reply(text, { cites: [], onJump: null, plainLinks: true, givenLinks: opens })).map((l) => l[1])).toEqual(opens);
  });

  it("an e-mail address is a link when it is itself what is read, however it was written; under other words it is none, nor in code", async () => {
    const mail = ["me@example.org", "mailto:me@example.org"];
    for (const text of ["写到 me@example.org，谢谢", "发到me@example.org就行", "**me@example.org**", "<me@example.org>", "[me@example.org](mailto:me@example.org)"]) {
      const shown = await reply(text);
      expect(links(shown), text).toEqual([mail]);
      expect(shown.querySelector(".md-host"), text).toBeNull();
      cleanup();
    }
    for (const text of ["`me@example.org`", "[写信](mailto:me@example.org)", "[you@example.org](mailto:me@example.org)", "[me@example.org](mailto:me@example.org?body=x)", "o'brien@example.org"]) {
      expect(links(await reply(text)), text).toEqual([]);
      cleanup();
    }
  });

  it.each(["运行 git clone git@github.com:a/b.git 就行", "**git@github.com:a/b.git**", "scp a.txt me@example.org:docs/", "me@example.org/x"])(
    "what only begins as an e-mail address does is none, as in a person's message: %s", async (text) => {
      const shown = await reply(text);
      expect(links(shown)).toEqual([]);
      expect(shown.textContent).toBe(text.replaceAll("**", ""));
    });

  it("an e-mail address ends where the sentence goes on", async () => {
    for (const text of ["写到 me@example.org：谢谢", "me@example.org, 或 you@example.org.", "me@example.org\n下一行"]) {
      expect(links(await reply(text)).map((l) => l[0]), text).toEqual(text.match(/[a-z]+@example\.org/g));
      cleanup();
    }
  });

  it("with somebody else's text in sight an e-mail address is text, as any address the run was not given", async () => {
    const shown = await reply("写到 me@example.org", { cites: [], onJump: null, plainLinks: true, givenLinks: [] });
    expect(links(shown)).toEqual([]);
    expect(shown.textContent).toBe("写到 me@example.org");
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
