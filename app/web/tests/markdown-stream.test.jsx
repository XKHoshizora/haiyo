// @vitest-environment jsdom
// A reply being written (StreamingAgentText): every piece is shown at once as plain text; the worker is asked for a
// tree at most every 300 ms, never twice at the same time; a tree is taken only if the text has not changed while it
// was being made (a stale one is dropped), and what came after the taken tree goes on where that one ends, plain, until the
// next; two late answers in a row and the rest of the reply is plain, with the note. A tree is drawn on from the one before it: what was
// there stays the same nodes, and what the reader has selected in it stays selected. The same rules paced, as the bubble
// shows a reply (revealed at frames, asked for what is shown).
import React, { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { AgentText, StreamingAgentText, STREAM_EVERY_MS, loadMarkdown } from "../src/ui/AgentText.jsx";
import { DEADLINE_MS, markdownClient } from "../src/ui/markdownClient.js";
import { MarkdownView, setFrameClock } from "../src/ui/markdownView.jsx";
import { renderToTree } from "../src/ui/markdownPipeline.js";
import { SLOW_TEXT_NOTE, isSlowText } from "../src/ui/slowTexts.jsx";
import { InList, SilentWorker, settle, useWorkers } from "./markdown-worker.js";

await loadMarkdown();

/** A worker whose answers the test gives. */
class HeldWorker extends SilentWorker {
  /** Answers the i-th text it was sent, as the pipeline would. */
  answer(i) {
    const { id, text } = this.sent[i];
    this.emit({ id, ...renderToTree(text, { now: () => 0 }) });
  }
}

let workers;
beforeEach(() => {
  sessionStorage.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  workers = [];
  useWorkers(() => workers[workers.push(new HeldWorker()) - 1]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const advance = async (ms) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
};
const sentTexts = () => workers.flatMap((w) => w.sent.map((m) => m.text));
const bubble = (text) => (
  <div className="bubble">
    <StreamingAgentText text={text} />
  </div>
);

describe("a reply being written", () => {
  it(`shows every piece at once, and asks for a tree at most every ${STREAM_EVERY_MS} ms, one at a time`, async () => {
    const { container, rerender } = render(bubble("# 标"));
    await settle();
    expect(sentTexts()).toEqual(["# 标"]);
    for (const piece of ["# 标题", "# 标题\n\n第", "# 标题\n\n第一"]) {
      rerender(bubble(piece));
      await settle();
      expect(container.textContent).toBe(piece); // plain, at once
    }
    // Nothing more is asked while the first is in flight.
    await advance(DEADLINE_MS - 50);
    expect(sentTexts()).toEqual(["# 标"]);
    workers[0].answer(0); // (the text has changed since: this tree is dropped)
    await settle();
    expect(container.querySelector(".md")).toBeNull();
    expect(sentTexts()).toEqual(["# 标"]);
    // Asked again once STREAM_EVERY_MS has passed since the last, for the text as it is then.
    await advance(STREAM_EVERY_MS - (DEADLINE_MS - 50));
    expect(sentTexts()).toEqual(["# 标", "# 标题\n\n第一"]);
    // Answered at once, the next is asked no sooner than STREAM_EVERY_MS after the last was.
    workers[0].answer(1);
    await settle();
    expect(container.querySelector(".md h1").textContent).toBe("标题");
    rerender(bubble("# 标题\n\n第一段"));
    await settle();
    expect(sentTexts()).toHaveLength(2);
    await advance(STREAM_EVERY_MS);
    expect(sentTexts()).toEqual(["# 标", "# 标题\n\n第一", "# 标题\n\n第一段"]);
  });

  it(`never two requests at a time, even when one waits behind another text for longer than ${STREAM_EVERY_MS} ms`, async () => {
    const client = markdownClient();
    const request = client.request;
    let open = 0;
    let most = 0;
    vi.spyOn(client, "request").mockImplementation((text, options) => {
      const answer = request.call(client, text, options);
      if (options?.remember === false) {
        open += 1;
        most = Math.max(most, open);
        answer.then(() => {
          open -= 1;
        });
      }
      return answer;
    });
    const { rerender } = render(<AgentText text="存着的回复" />);
    await settle();
    rerender(
      <>
        <AgentText text="存着的回复" />
        {bubble("流 1")}
      </>,
    );
    await settle();
    expect(sentTexts()).toEqual(["存着的回复"]); // the stream's text waits behind it
    await advance(DEADLINE_MS - 10);
    workers[0].answer(0);
    await settle();
    expect(sentTexts()).toEqual(["存着的回复", "流 1"]); // sent 240 ms after it was asked for
    rerender(
      <>
        <AgentText text="存着的回复" />
        {bubble("流 1 2")}
      </>,
    );
    await advance(STREAM_EVERY_MS - (DEADLINE_MS - 10)); // 300 ms since it was asked for: still in flight
    expect(most).toBe(1);
    expect(sentTexts()).toEqual(["存着的回复", "流 1"]);
    workers[0].answer(1); // (stale: dropped) — and only now the next is asked for
    await settle();
    expect(sentTexts()).toEqual(["存着的回复", "流 1", "流 1 2"]);
    expect(most).toBe(1);
  });

  it("a stale tree is dropped; the taken tree stays, with what came after it shown plain after it, until the next", async () => {
    const { container, rerender } = render(bubble("**粗体**"));
    await settle();
    workers[0].answer(0);
    await settle();
    expect(container.querySelector(".md strong").textContent).toBe("粗体");
    rerender(bubble("**粗体** 然后 *斜"));
    await settle();
    // The taken tree, then the new text as it came, plain.
    expect(container.querySelector(".md strong").textContent).toBe("粗体");
    expect(container.textContent).toBe("粗体 然后 *斜");
    expect(container.querySelector("em")).toBeNull();
    await advance(STREAM_EVERY_MS);
    expect(sentTexts()).toEqual(["**粗体**", "**粗体** 然后 *斜"]);
    rerender(bubble("**粗体** 然后 *斜体*"));
    await settle();
    workers[0].answer(1); // made for a text that has changed since: dropped
    await settle();
    expect(container.querySelector("em")).toBeNull();
    expect(container.textContent).toBe("粗体 然后 *斜体*");
    await advance(STREAM_EVERY_MS);
    workers[0].answer(2);
    await settle();
    expect(container.querySelector(".md em").textContent).toBe("斜体");
    expect(container.textContent).toBe("粗体 然后 斜体");
  });

  describe("what is written after a taken tree goes on where that one ends, as it will stand there", () => {
    /** The bubble once the tree of `text` is taken and `more` has come after it. */
    async function grown(text, more) {
      const { container, rerender } = render(bubble(text));
      await settle();
      workers[0].answer(0);
      await settle();
      expect(container.querySelector(".md")).not.toBeNull();
      rerender(bubble(text + more));
      await settle();
      expect(sentTexts()).toEqual([text]); // (no tree was asked for these words)
      return {
        container,
        more: (next) => rerender(bubble(text + more + next)),
        /** The next tree is asked for, and taken. */
        next: async () => {
          await advance(STREAM_EVERY_MS);
          expect(sentTexts()).toHaveLength(2);
          workers[0].answer(1);
          await settle();
        },
      };
    }
    /** What stands under the tree. */
    const under = (container) => [...container.querySelectorAll(".md-text > :not(.md)")].map((el) => el.textContent).join("");

    it.each([
      ["a sentence", "先说第一天", "。先说第二天", "p", "先说第一天。先说第二天"],
      ["a sentence after bold words", "先说 **第一天**", "。", "p", "先说 第一天。"],
      ["words with a space between them", "one two ", "three", "p", "one two three"],
      ["a new line of the same paragraph", "第一行", "\n第二行", "p", "第一行\n第二行"],
      ["a point of a list", "要带：\n\n- 雨伞\n- 充电", "器", "li:last-child", "充电器"],
      ["a point of a list inside a point", "- 要带\n  1. 雨", "伞", "li li", "雨伞"],
      ["a point of a list of paragraphs", "- 一\n\n- 二", "号", "li:last-child p", "二号"],
      ["a quotation", "> 他说", "好", "blockquote p", "他说好"],
      ["a heading", "## 第一", "天", "h2", "第一天"],
      ["code", "```js\nconst a", " = 1;\nconst b", "pre code", "const a = 1;\nconst b"],
      ["code, at a new line", "```js\nconst a\n", "const b", "pre code", "const a\nconst b"],
      ["code whose first line is still written", "```j", "s\nconst a", "pre code", "const a"],
      ["a formula being written, at a new line", "$$\na\n", "b", "p", "$$\na\nb"],
      ["a formula being written, after a blank line in it", "$$\na\n", "\nb", "p", "$$\na\n\nb"],
      ["words after a space only the page keeps", "a&nbsp;", "test", "p", "a\u00a0test"],
      ["words after a wide space", "甲　", "乙", "p", "甲　乙"],
      ["a line that begins with a number or a dash", "- 一", "\n2 号\n-3 度", "li", "一\n2 号\n-3 度"],
    ])("%s", async (_what, text, more, where, whole) => {
      const { container } = await grown(text, more);
      expect(container.querySelector(`.md ${where}`).textContent).toBe(whole);
      expect(under(container)).toBe("");
    });

    /** Rows and points: `whole`, what the place in the tree says meanwhile; `then`, all points or cells once the next tree is there; `plain`, where nothing comes. */
    const WAITING = [
      ["the next row of a table", "|一|二|\n|-|-|\n|1|2|", "\n|3", "td", ["1", "2"], ["1", "2", "3", ""], "12|3"],
      ["the rest of a row", "|一|二|\n|-|-|\n|1|", "2|\n|3|4|", "td", ["1", ""], ["1", "2", "3", "4"], "12|\n|3|4|"],
      ["a new point", "- 雨伞\n- 充电", "器\n- 外套", "li", ["雨伞", "充电器"], ["雨伞", "充电器", "外套"], "雨伞充电器\n- 外套"],
      ["a new point after a blank line", "- 一\n\n- 二", "号\n\n- 三", "li", ["一", "二号"], ["一", "二号", "三"], "一二号- 三"],
      ["points inside a point", "- 要带", "的\n  1. 雨伞\n  2. 外套", "li", ["要带的"], ["要带的雨伞外套", "雨伞", "外套"], "要带的\n  1. 雨伞\n  2. 外套"],
      ["the first point after a sentence", "要带", "：\n- 雨伞", "p, li", ["要带："], ["要带：", "雨伞"], "要带：\n- 雨伞"],
    ];
    const said = (container, where) => [...container.querySelectorAll(`.md :is(${where})`)].map((el) => el.textContent.replaceAll("\n", ""));

    it.each(WAITING)("%s waits for the next tree, which shows it as what it is", async (_what, text, more, where, whole, then) => {
      const { container, next } = await grown(text, more);
      expect([said(container, where), under(container)]).toEqual([whole, ""]);
      await next();
      expect([said(container, where), under(container)]).toEqual([then, ""]);
    });

    // The last of a reply: nothing more comes, and nothing else happens that could show it.
    it.each([
      ...WAITING,
      ["the number of a point that never came", "一共\n", "5", "p", [], [], "一共\n5"],
      ["its mark", "- 雨伞\n- 充电", "器\n-", "li", [], [], "雨伞充电器\n-"],
    ])("%s is there to read a moment later where the next tree is late: it is not hidden for good", async (_what, text, more, _where, _whole, _then, plain) => {
      const { container } = await grown(text, more);
      const shown = () => container.querySelector(".md-text").textContent.replace(/^一二(?=1)/, "");
      const flat = (words) => words.replaceAll("\n", "");
      expect(flat(shown())).not.toBe(flat(plain));
      await advance(STREAM_EVERY_MS + DEADLINE_MS + 100);
      expect(flat(shown())).toBe(flat(plain));
      expect(container.querySelector(".md")).not.toBeNull();
      // (It stays so, whatever became of that answer.)
      await advance(5000);
      expect(flat(shown())).toBe(flat(plain));
    });

    it("so it is where the reply was stopped, its message not there yet", async () => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const stopped = (text) => (
        <div className="bubble">
          <StreamingAgentText text={text} paced all />
        </div>
      );
      const { container, rerender } = render(stopped("- 雨伞"));
      await settle();
      workers.at(-1).answer(0);
      await advance(STREAM_EVERY_MS);
      rerender(stopped("- 雨伞\n- 水"));
      await advance(20);
      expect(container.querySelector(".md").textContent).not.toContain("水");
      await advance(STREAM_EVERY_MS + DEADLINE_MS + 100);
      expect(container.querySelector(".md li").textContent).toBe("雨伞\n- 水");
    });

    it("words that go on wait no longer than that either, and the next tree in time takes them in", async () => {
      const { container, more } = await grown("- 雨伞", "\n- 水");
      await advance(100);
      more("和");
      await advance(STREAM_EVERY_MS + DEADLINE_MS + 100);
      expect(container.querySelector(".md li").textContent).toBe("雨伞\n- 水和");
      more("和面包");
      await settle();
      workers.at(-1).answer(workers.at(-1).sent.length - 1);
      await settle();
      expect(said(container, "li")).toEqual(["雨伞", "水和面包"]);
    });

    it.each([
      ["a number", "1. 雨伞", "\n2", ". 水", "li", ["雨伞"], ["雨伞", "水"]],
      ["a dash", "要带：", "\n-", " 水", ":is(p, h2, li)", ["要带："], ["要带：", "水"]],
      ["the very first number", "", "1", ". 水", "li", [], ["水"]],
    ])("a tree is never made of a line that may yet begin a point: %s", async (_what, text, mark, more, where, whole, then) => {
      const { container, rerender } = render(bubble(text));
      await settle();
      if (text) workers[0].answer(0);
      await settle();
      rerender(bubble(text + mark));
      await advance(STREAM_EVERY_MS);
      rerender(bubble(text + mark + more));
      await settle();
      expect(sentTexts().filter((asked) => asked.endsWith(mark))).toEqual([]);
      expect(said(container, where)).toEqual(whole);
      workers[0].answer(workers[0].sent.length - 1);
      await settle();
      expect(said(container, where)).toEqual(then);
    });

    it.each([
      ["a new paragraph", "第一段。", "\n\n第二段", "p", "第一段。", "第二段"],
      ["the end of a paragraph and a new one", "第一", "段。\n\n第二段", "p", "第一段。", "第二段"],
      ["a paragraph after the blank line was drawn", "第一段。\n\n", "第二段", "p", "第一段。", "第二段"],
      ["the words under a heading", "# 标", "题\n正文", "h1", "标题", "正文"],
      ["the words after code that closes", "```\nconst a", ";\n```\n\n然后", "pre code", "const a;", "然后"],
      ["the words after closed code", "```\nconst a\n```", "\n然后", "pre code", "const a\n", "然后"],
      ["the words after code whose closing line was half written", "```\nconst a\n``", "`\n然后", "pre code", "const a\n``", "然后"],
      ["the words after indented code", "看：\n\n    const a", "\n\n然后", "pre code", "const a\n", "然后"],
      ["the words after a table", "|一|二|\n|-|-|\n|1|2|", "\n|3|4|\n\n然后", "td:last-child", "2", "然后"],
      ["a paragraph after a point, and the points after that", "- 一", "\n\n然后：\n- 二", "li", "一", "然后：\n- 二"],
    ])("under it: %s", async (_what, text, more, where, whole, below) => {
      const { container } = await grown(text, more);
      expect(container.querySelector(`.md ${where}`).textContent).toBe(whole);
      expect(under(container)).toBe(below);
    });

    it("a card being written is under it, never in a sentence", async () => {
      const { container } = await grown("看图：", "\n```mermaid\nflowchart LR");
      expect(container.querySelector(".md p").textContent.trim()).toBe("看图：");
      expect(container.querySelector('.md-text > [aria-busy="true"]').textContent).toBe("图");
    });

    it("a card after a new point is there while the point waits, also once it is closed", async () => {
      const { container } = await grown("- 一", "\n- 看图：\n```mermaid\nflowchart LR\nA-->B\n```");
      expect(container.querySelector(".md li").textContent).toBe("一");
      expect(container.querySelector('.md-text > [aria-busy="true"]')?.textContent).toBe("图");
      expect(under(container)).toBe("图");
    });

    it("a card under a sentence keeps its place while the stored message takes the bubble's", async () => {
      const whole = "看图：\n```mermaid\nflowchart LR\nA-->B\n```";
      const { container, rerender } = render(<InList><StreamingAgentText key="writing" text="看图：" /></InList>);
      await settle();
      workers[0].answer(0);
      await settle();
      rerender(<InList><StreamingAgentText key="writing" text={whole} /></InList>);
      await settle();
      rerender(<InList heir="m2"><AgentText key="stored" id="m2" text={whole} /></InList>);
      expect(container.querySelector('.md-text > [aria-busy="true"]').textContent).toBe("图");
      expect(container.textContent).not.toContain("flowchart");
      await settle();
      expect(container.querySelector('.md-text > [aria-busy="true"]').textContent).toBe("图");
      expect(container.textContent).not.toContain("flowchart");
    });

    it("costs the words that came, however long the answer is: nothing of the tree is touched", async () => {
      const { container, more } = await grown(`${"一段话。\n\n".repeat(200)}最后`, "一");
      const seen = [];
      const watch = new MutationObserver((changes) => seen.push(...changes));
      watch.observe(container, { subtree: true, childList: true, characterData: true, attributes: true });
      more("句");
      await settle();
      watch.disconnect();
      expect(seen.map((change) => [change.type, change.target.data])).toEqual([["characterData", "一句"]]);
      expect([...container.querySelectorAll(".md p")].at(-1).textContent).toBe("最后一句");
    });
  });

  describe("the next tree is drawn on from the one before", () => {
    /** A reply written tree by tree: `to(text)` gives it that text, and has its tree taken. */
    async function writing(text) {
      const { container, rerender } = render(bubble(text));
      await settle();
      workers[0].answer(0);
      await settle();
      let answered = 1;
      const to = async (next) => {
        rerender(bubble(next));
        await advance(STREAM_EVERY_MS);
        workers[0].answer(answered++);
        await settle();
      };
      return { container, to };
    }
    const selected = () => document.getSelection().toString();
    /** Where what is selected begins in the text of `container`. */
    function placeOf(container) {
      const before = document.createRange();
      const { startContainer, startOffset } = document.getSelection().getRangeAt(0);
      before.setStart(container, 0);
      before.setEnd(startContainer, startOffset);
      return before.toString().length;
    }
    /** Selects the words `words` (the `nth` of them), which are in one node or in several, inside `el`. */
    function select(el, words, nth = 0) {
      let at = el.textContent.indexOf(words);
      for (let n = 0; n < nth; n += 1) at = el.textContent.indexOf(words, at + 1);
      const point = (offset) => {
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let left = offset;
        while (walk.nextNode()) {
          if (left <= walk.currentNode.length) return [walk.currentNode, left];
          left -= walk.currentNode.length;
        }
        throw new Error(`not there: ${words}`);
      };
      document.getSelection().setBaseAndExtent(...point(at), ...point(at + words.length));
      expect(selected()).toBe(words);
    }

    it("what is finished keeps its elements and its words' nodes: headings, paragraphs, lists, tables and code", async () => {
      const done = "# 标题\n\n第一**段**。\n\n- 一\n- 二\n\n|甲|乙|\n|-|-|\n|1|2|\n\n```js\nconst a = 1;\n```\n\n";
      const { container, to } = await writing(`${done}最后`);
      const all = () => {
        // (But the place for the newest words: it is wherever the reply goes on.)
        const walk = document.createTreeWalker(container.querySelector(".md"), NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
          node.className === "md-grow" ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        );
        const nodes = [walk.currentNode];
        while (walk.nextNode()) nodes.push(walk.currentNode);
        return nodes;
      };
      const before = all();
      await to(`${done}最后一段。\n\n## 又一`);
      await to(`${done}最后一段。\n\n## 又一个\n\n说`);
      const after = new Set(all());
      expect(before.filter((node) => !after.has(node)).map((node) => node.nodeName)).toEqual([]);
      expect(container.querySelector(".md").textContent.replaceAll("\n", "")).toBe("标题第一段。一二甲乙12const a = 1;复制最后一段。又一个说");
    });

    it("words selected in a finished block stay selected, and so do those in the block being written, also once it is finished", async () => {
      const { container, to } = await writing("第一段说时间。\n\n第二段说地点");
      select(container.querySelector(".md p"), "说时间");
      await to("第一段说时间。\n\n第二段说地点，在");
      expect(selected()).toBe("说时间");
      select(container.querySelector(".md p:last-child"), "说地点，");
      await to("第一段说时间。\n\n第二段说地点，在山下");
      expect(selected()).toBe("说地点，");
      await to("第一段说时间。\n\n第二段说地点，在山下。\n\n第三");
      expect(selected()).toBe("说地点，");
      expect([...container.querySelectorAll(".md p")].map((p) => p.textContent)).toEqual(["第一段说时间。", "第二段说地点，在山下。", "第三"]);
    });

    it("they stay when words after them turn bold, and in code while it is written", async () => {
      const { container, to } = await writing("先去湖边");
      await to("先去湖边，再**上");
      select(container.querySelector(".md p"), "湖边");
      await to("先去湖边，再**上山**");
      expect(container.querySelector(".md strong").textContent).toBe("上山");
      expect(selected()).toBe("湖边");
      await to("先去湖边，再**上山**\n\n```js\nconst a = 1;\n");
      select(container.querySelector(".md code"), "a = 1");
      await to("先去湖边，再**上山**\n\n```js\nconst a = 1;\nconst b = 2;\n");
      expect(container.querySelector(".md code").textContent).toContain("const b = 2;");
      expect(selected()).toBe("a = 1");
    });

    it("a selection that ends in the newest words, which no tree holds yet, is the same words once one does, and grows no further", async () => {
      const { container, rerender } = render(bubble("先去湖边"));
      await settle();
      workers[0].answer(0);
      await settle();
      rerender(bubble("先去湖边，再上山看看"));
      await settle();
      select(container.querySelector(".md p"), "湖边，再上山");
      await advance(STREAM_EVERY_MS);
      workers[0].answer(1);
      await settle();
      expect(selected()).toBe("湖边，再上山");
      rerender(bubble("先去湖边，再上山看看，然后"));
      await advance(STREAM_EVERY_MS);
      workers[0].answer(2);
      await settle();
      expect(selected()).toBe("湖边，再上山");
      expect(container.querySelector(".md p").textContent).toBe("先去湖边，再上山看看，然后");
      expect(container.querySelector(".md-grow").textContent).toBe("");
    });

    it("they stay when the words after them, that came at once with them, turn bold", async () => {
      const { container, to } = await writing("先去湖边，再**上");
      select(container.querySelector(".md p"), "湖边");
      await to("先去湖边，再**上山**，看`日");
      expect(selected()).toBe("湖边");
      select(container.querySelector(".md p"), "，看");
      await to("先去湖边，再**上山**，看`日落`");
      expect(container.querySelector(".md p").textContent).toBe("先去湖边，再上山，看日落");
      expect(selected()).toBe("，看");
    });

    it("words of the newest that the next tree does not hold yet stay selected too, alone or from before", async () => {
      // (Paced: a tree is taken also when more has come since it was asked for. Its frames tell the time by Date.now().)
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const all = (text) => (
        <div className="bubble">
          <StreamingAgentText text={text} paced all />
        </div>
      );
      for (const picked of ["日落", "湖边，再上山看看"]) {
        const { container, rerender, unmount } = render(all("先去湖边"));
        await settle();
        const worker = workers.at(-1);
        const first = worker.sent.length - 1;
        worker.answer(first);
        await advance(STREAM_EVERY_MS);
        rerender(all("先去湖边，再上山"));
        await advance(20);
        rerender(all("先去湖边，再上山看看日落"));
        await advance(20);
        expect(container.querySelector(".md-grow").textContent).toBe("，再上山看看日落");
        select(container.querySelector(".md p"), picked);
        worker.answer(first + 1);
        await settle();
        await advance(50);
        expect(container.querySelector(".md-grow").textContent).toBe("看看日落");
        expect(selected()).toBe(picked);
        expect(container.querySelector(".md p").textContent).toBe("先去湖边，再上山看看日落");
        unmount();
      }
    });

    describe("the stored message takes the bubble's place", () => {
      /** The reply `text` written and its tree taken; `store(whole)`: its message drawn in the bubble's place; `answer(i)`: the i-th text asked for. */
      async function written(text, more = "") {
        const { container, rerender } = render(<InList><StreamingAgentText key="writing" text={text} /></InList>);
        await settle();
        workers[0].answer(0);
        await settle();
        rerender(<InList><StreamingAgentText key="writing" text={text + more} /></InList>);
        await settle();
        return {
          container,
          store: (whole) => rerender(<InList heir="m2"><AgentText key="stored" id="m2" text={whole} /></InList>),
          answer: async (i) => {
            workers[0].answer(i);
            await settle();
            await advance(20);
          },
        };
      }

      it("its text goes on as it was drawn, never as Markdown for a moment, until its own tree is there", async () => {
        const { container, store, answer } = await written("## 出发\n\n先去**湖边**，再", "上山");
        const drawn = container.querySelector(".md-text").textContent;
        store("## 出发\n\n先去**湖边**，再上山。");
        expect(container.querySelector(".md strong").textContent).toBe("湖边");
        expect(container.querySelector(".md-text").textContent).toBe(`${drawn}。`);
        await settle();
        expect(sentTexts()).toHaveLength(2);
        await answer(1);
        expect(container.querySelector(".md p").textContent).toBe("先去湖边，再上山。");
        expect(container.querySelector(".md-grow")).toBeNull();
      });

      it.each([
        ["in a finished block", "说**时间**和人", false],
        ["from one block to the next", "时间和人。\n第二段说", false],
        ["backwards, up to the newest words, which no tree holds", "地点，在山", true],
      ])("words selected %s stay selected, through its own tree too", async (_what, marked, backward) => {
        const words = marked.replaceAll("**", "");
        const { container, store, answer } = await written("第一段说**时间**和人。\n\n第二段说地点", "，在山下");
        select(container, words);
        const { anchorNode, anchorOffset, focusNode, focusOffset } = document.getSelection();
        if (backward) document.getSelection().setBaseAndExtent(focusNode, focusOffset, anchorNode, anchorOffset);
        store("第一段说**时间**和人。\n\n第二段说地点，在山下。");
        await settle();
        expect(selected()).toBe(words);
        await answer(1);
        expect(container.querySelector(".md p:last-child").textContent).toBe("第二段说地点，在山下。");
        expect(selected()).toBe(words);
        const now = document.getSelection();
        const range = now.getRangeAt(0);
        expect([now.focusNode, now.focusOffset]).toEqual(backward ? [range.startContainer, range.startOffset] : [range.endContainer, range.endOffset]);
      });

      it("a reply so short that no tree of it came: what is selected stays, though its markers go", async () => {
        const { container, rerender } = render(<InList><StreamingAgentText key="writing" text="**好**，周日见" /></InList>);
        await settle();
        select(container, "周日");
        rerender(<InList heir="m2"><AgentText key="stored" id="m2" text="**好**，周日见" /></InList>);
        await settle();
        expect(selected()).toBe("周日");
        workers[0].answer(0);
        await settle();
        await advance(20);
        expect(container.querySelector(".md strong").textContent).toBe("好");
        expect(selected()).toBe("周日");
      });

      it.each([
        ["the first", 0],
        ["the second", 1],
      ])("of words that stand there twice, %s stay selected, though the marks before them go", async (_which, nth) => {
        const text = "**周一**去西湖，西湖边住一晚";
        const { container, rerender } = render(<InList><StreamingAgentText key="writing" text={text} /></InList>);
        await settle();
        select(container, "西湖", nth);
        rerender(<InList heir="m2"><AgentText key="stored" id="m2" text={text} /></InList>);
        await settle();
        expect(placeOf(container)).toBe([7, 10][nth]);
        workers[0].answer(0);
        await settle();
        await advance(20);
        expect(container.querySelector(".md strong").textContent).toBe("周一");
        expect([selected(), placeOf(container)]).toEqual(["西湖", [3, 6][nth]]);
      });

      it("another message that begins alike is like any: older ones loaded meanwhile, or one that comes beside the reply", async () => {
        const page = (heir, more) => <InList heir={heir}><StreamingAgentText key="writing" text="好的，" />{more}</InList>;
        const { container, rerender } = render(page(null, null));
        await settle();
        workers[0].answer(0);
        await settle();
        expect(container.querySelectorAll(".md")).toHaveLength(1);
        rerender(page(null, <AgentText key="older" id="m1" text="好的，周末见" />));
        rerender(page("m3", <><AgentText key="older" id="m1" text="好的，周末见" /><AgentText key="beside" id="m2" text="好的，记下了" /></>));
        await settle();
        expect(container.querySelectorAll(".md")).toHaveLength(1);
        expect(container.textContent).toBe("好的，好的，周末见好的，记下了");
      });

      it("what begins in a message above and ends in the reply keeps both its ends; what the reader selected since is left alone", async () => {
        const page = (child, heir = null) => (
          <InList heir={heir}>
            <p>上一条</p>
            {child}
            <p>下一条</p>
          </InList>
        );
        const { container, rerender } = render(page(<StreamingAgentText key="writing" text="先去湖边" />));
        await settle();
        workers[0].answer(0);
        await settle();
        select(container, "一条先去");
        rerender(page(<AgentText key="stored" id="m2" text="先去湖边" />, "m2"));
        await settle();
        expect(selected()).toBe("一条先去");
        select(container.querySelector("li > p:last-of-type"), "下一");
        workers[0].answer(1);
        await settle();
        await advance(20);
        expect(selected()).toBe("下一");
      });
    });

    it("a tree there is no room for is not shown, nor the one before it: the reply is plain", async () => {
      function Room({ text }) {
        const list = useRef(null);
        return (
          <MarkdownView listRef={list} budget={12}>
            <ol ref={list}>
              <li>
                <StreamingAgentText text={text} />
              </li>
            </ol>
          </MarkdownView>
        );
      }
      const { container, rerender } = render(<Room text="- 一" />);
      await settle();
      workers[0].answer(0);
      await settle();
      expect(container.querySelector(".md li").textContent).toBe("一");
      const long = "- 一\n".repeat(20);
      rerender(<Room text={long} />);
      await advance(STREAM_EVERY_MS);
      workers[0].answer(1);
      await settle();
      expect(container.querySelector(".md")).toBeNull();
      expect(container.textContent).toBe(long);
    });
  });

  it("two late answers in a row: the rest of the reply is plain with the note, and nothing more is asked", async () => {
    const { container, rerender } = render(bubble("慢 1"));
    await settle();
    await advance(DEADLINE_MS);
    expect(workers[0].terminated).toBe(true);
    expect(container.querySelector(".md-note")).toBeNull();
    rerender(bubble("慢 1 2"));
    await advance(STREAM_EVERY_MS);
    expect(sentTexts()).toEqual(["慢 1", "慢 1 2"]);
    await advance(DEADLINE_MS);
    expect(workers[1].terminated).toBe(true);
    expect(container.textContent).toBe(`慢 1 2${SLOW_TEXT_NOTE}`);
    for (const piece of ["慢 1 2 3", "慢 1 2 3 **4**"]) {
      rerender(bubble(piece));
      await advance(STREAM_EVERY_MS * 2);
      expect(container.textContent).toBe(`${piece}${SLOW_TEXT_NOTE}`);
    }
    expect(sentTexts()).toHaveLength(2);
    // The pieces of a reply are never remembered: the stored message is judged on its own.
    expect(isSlowText("慢 1")).toBe(false);
    expect(isSlowText("慢 1 2")).toBe(false);
  });

  it("a late answer followed by one in time starts the count again", async () => {
    const { container, rerender } = render(bubble("一"));
    await settle();
    await advance(DEADLINE_MS); // late
    expect(container.querySelector(".md-note")).toBeNull();
    rerender(bubble("一 **二**"));
    await advance(STREAM_EVERY_MS - DEADLINE_MS);
    workers[1].answer(0); // in time
    await settle();
    expect(container.querySelector(".md strong").textContent).toBe("二");
    rerender(bubble("一 **二** 三"));
    await advance(STREAM_EVERY_MS);
    await advance(DEADLINE_MS); // late again: one in a row
    expect(container.querySelector(".md-note")).toBeNull();
    expect(container.textContent).toBe("一 二 三");
  });

  describe("paced, as a reply being written is shown (its frames run on the fake clock: tests/setup.js)", () => {
    beforeEach(() => {
      // (The frames tell the time by Date.now(): it moves with the clock here.)
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    const paced = (text) => (
      <div className="bubble">
        <StreamingAgentText text={text} paced />
      </div>
    );
    // 6 006 characters in one piece: revealed over some 600 ms of frames.
    const BURST = `# 标题\n\n${"一二三四五六七八九十".repeat(600)}`;

    it("keeps a partially revealed display fence out of the plain tail while the worker catches up", async () => {
      const text = "# 标题\n\n```ratings\n甲|很高|" + "长".repeat(180) + "\n```\n尾";
      const { container } = render(paced(text));
      let sawPreview = false;
      let answered = 0;
      for (let i = 0; i < 60; i += 1) {
        await advance(16);
        expect(container.textContent).not.toContain("甲|");
        if (container.querySelector('[aria-busy="true"]')) sawPreview = true;
        const worker = workers[0];
        if (worker && worker.sent.length > answered) {
          worker.answer(answered++);
          await settle();
        }
      }
      expect(sawPreview).toBe(true);
      expect(container.querySelector(".rating-list")).toBeTruthy();
      expect(container.textContent).toContain("尾");
    });

    it(`asks for what is shown, at most every ${STREAM_EVERY_MS} ms and one at a time, while more is revealed at every frame`, async () => {
      const { container } = render(paced(BURST));
      await settle();
      expect(sentTexts()).toEqual([]); // nothing shown yet: nothing to ask for
      await advance(16); // the first frame
      expect(sentTexts()).toHaveLength(1);
      const [first] = sentTexts();
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThan(BURST.length);
      expect(BURST.startsWith(first)).toBe(true);
      // The frames go on revealing; nothing more is asked while the first is in flight.
      await advance(DEADLINE_MS - 50);
      expect(sentTexts()).toHaveLength(1);
      expect(container.textContent.length).toBeGreaterThan(first.length);
      // Answered in time: taken (what is shown is the same text, grown), the rest plain after it.
      workers[0].answer(0);
      await settle();
      expect(container.querySelector(".md h1").textContent).toBe("标题");
      // The next is asked STREAM_EVERY_MS after the first was sent, not sooner, for what is shown then.
      await advance(STREAM_EVERY_MS - (DEADLINE_MS - 50) - 1);
      expect(sentTexts()).toHaveLength(1);
      await advance(1);
      expect(sentTexts()).toHaveLength(2);
      expect(sentTexts()[1].length).toBeGreaterThan(first.length);
      expect(BURST.startsWith(sentTexts()[1])).toBe(true);
      expect(sentTexts()[1].length).toBeLessThan(BURST.length); // (still being revealed: not what was received)
    });

    it(`never two requests at a time, even when one waits behind another text for longer than ${STREAM_EVERY_MS} ms`, async () => {
      const client = markdownClient();
      const request = client.request;
      let open = 0;
      let most = 0;
      vi.spyOn(client, "request").mockImplementation((text, options) => {
        const answer = request.call(client, text, options);
        if (options?.remember === false) {
          open += 1;
          most = Math.max(most, open);
          answer.then(() => {
            open -= 1;
          });
        }
        return answer;
      });
      const { rerender } = render(<AgentText text="存着的回复" />);
      await settle();
      rerender(
        <>
          <AgentText text="存着的回复" />
          {paced(BURST)}
        </>,
      );
      await advance(16); // the first frame: what is shown is asked for, behind the stored text
      expect(sentTexts()).toEqual(["存着的回复"]);
      await advance(DEADLINE_MS - 30);
      workers[0].answer(0);
      await settle();
      expect(sentTexts()).toHaveLength(2); // sent now, some 220 ms after it was asked for
      await advance(STREAM_EVERY_MS - (DEADLINE_MS - 30)); // 300 ms since it was asked for: still in flight
      expect(sentTexts()).toHaveLength(2);
      expect(most).toBe(1);
      workers[0].answer(1);
      await settle();
      expect(sentTexts()).toHaveLength(3); // only now the next is asked for
      expect(most).toBe(1);
      expect(BURST.startsWith(sentTexts()[2])).toBe(true);
      expect(sentTexts()[2].length).toBeGreaterThan(sentTexts()[1].length);
    });

    it("two late answers in a row: what is left is revealed plain with the note, and nothing more is asked", async () => {
      const { container, rerender } = render(paced(BURST));
      await advance(16);
      expect(sentTexts()).toHaveLength(1);
      await advance(DEADLINE_MS); // late
      expect(workers[0].terminated).toBe(true);
      expect(container.querySelector(".md-note")).toBeNull();
      await advance(STREAM_EVERY_MS - DEADLINE_MS); // asked again, of a new worker, for what is shown now
      expect(sentTexts()).toHaveLength(2);
      expect(sentTexts()[1].length).toBeGreaterThan(sentTexts()[0].length);
      await advance(DEADLINE_MS); // late again
      expect(workers[1].terminated).toBe(true);
      expect(container.querySelector(".md-note").textContent).toBe(SLOW_TEXT_NOTE);
      expect(container.textContent.length).toBeLessThan(BURST.length + SLOW_TEXT_NOTE.length);
      // The frames reveal the rest, plain, with the note after it; more text too.
      await advance(2000);
      expect(container.textContent).toBe(`${BURST}${SLOW_TEXT_NOTE}`);
      rerender(paced(`${BURST} **再来**`));
      await advance(2000);
      expect(container.textContent).toBe(`${BURST} **再来**${SLOW_TEXT_NOTE}`);
      expect(sentTexts()).toHaveLength(2);
      // The pieces of a reply are never remembered: the stored message is judged on its own.
      for (const text of sentTexts()) expect(isSlowText(text)).toBe(false);
    });
  });

  it("a tree is shown at an animation frame; what came between its arrival and the frame is shown after it, plain", async () => {
    const frames = [];
    setFrameClock((run) => frames.push(run));
    try {
      const { container, rerender } = render(bubble("**一**"));
      await settle();
      workers[0].answer(0);
      await settle();
      expect(frames).toHaveLength(1);
      expect(container.querySelector(".md")).toBeNull(); // not before the frame
      await act(async () => frames.shift()());
      await settle();
      expect(container.querySelector(".md strong").textContent).toBe("一");
      // The next tree arrives for the text as it is, and more text comes before its frame.
      rerender(bubble("**一** *二*"));
      await advance(STREAM_EVERY_MS);
      workers[0].answer(1);
      await settle();
      rerender(bubble("**一** *二* 三"));
      await settle();
      expect(container.textContent).toBe("一 *二* 三");
      while (frames.length > 0) await act(async () => frames.shift()());
      await settle();
      expect(container.querySelector(".md em").textContent).toBe("二");
      expect(container.textContent).toBe("一 二 三");
      // A tree that arrives for a text that has changed meanwhile is dropped, as before: no frame is asked for it.
      await advance(STREAM_EVERY_MS);
      rerender(bubble("**一** *二* 三 `四`"));
      await settle();
      workers[0].answer(2);
      await settle();
      expect(frames).toHaveLength(0);
      expect(container.querySelector(".md code")).toBeNull();
    } finally {
      setFrameClock((run) => queueMicrotask(run));
    }
  });
});
