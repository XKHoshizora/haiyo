// An Agent's rendered text, shown: its own chunk (with KaTeX's stylesheet and fonts), loaded the first time an Agent's
// text has a tree to show (AgentChatBits.jsx). The tree was made by the Markdown worker (markdownPipeline.js) and has
// been checked on this thread (markdownTree.js) before it gets here; this only turns it into React elements — a walk
// as deep as the tree, which is at most TREE_DEPTH — with the app's own parts:
//   - every link opens a new tab, with rel="noopener noreferrer nofollow", its real address as its tooltip, and its real
//     host after its text (always: also when the text is that address), both isolated from the text around them; in a reply
//     written with somebody else's text in sight, only an address its run was given opens anything (`Link`);
//   - a code block has 复制, a table scrolls sideways inside the bubble;
//   - a closed display fence is a picture or a card (ui/DiagramBlock.jsx).
import React, { Fragment, createElement, memo, useContext, useRef } from "react";
import { Cite, CitesContext } from "./cites.jsx";
import { CodeBlock } from "./CodeBlock.jsx";
import { DiagramBlock } from "./DiagramBlock.jsx";
import { diagramKind } from "./diagramSource.js";
import { linkTextShown, safeHref, withoutBidiControls } from "./markdownRules.js";
import { mentionParts, withoutMarks } from "./mentionMarks.js";
import { MentionTag } from "./MentionText.jsx";
import { WideTable } from "./WideTable.jsx";
import { mailOf } from "../../../shared/addresses.mjs";
import { shownHost } from "./markdownTree.js";
import "katex/dist/katex.min.css";

/**
 * A link: its text (one plain text, by the tree's check; put on one short line once more here), then where it really
 * goes, always: one space and the real host in ASCII brackets, `文档 (docs.example)` — no mark of any one language (the
 * text is trimmed, so the space is the only one). The link, the space and the note are one isolated wrapper. Without a
 * safe address it is its text alone.
 *
 * `held` (a reply whose run had read something its owner did not write — a page, a file, another member's line: the message's
 * `plainLinks`, cites.jsx): only an address its run was given word for word (`givenLinks`) is a link. Any other is text: what it is
 * called and then the WHOLE address, so that a person sees what it carries, and can still copy it. A reply still being written
 * (`writing`) shows no link at all: what its run has read is said with its stored message.
 */
function Link({ href, text, held = null }) {
  const safe = safeHref(href);
  const cleaned = linkTextShown(withoutMarks(text));
  if (!safe) {
    // An e-mail address says itself where it goes: a link, and no host after it; text in a reply whose links are held.
    if (held || cleaned === "" || mailOf(href) !== cleaned) return cleaned;
    return (
      <span className="md-link" dir="auto">
        <a href={href} title={cleaned} rel="noopener noreferrer nofollow" dir="auto">
          {cleaned}
        </a>
      </span>
    );
  }
  const host = (
    <span className="md-host" dir="auto">
      ({withoutBidiControls(shownHost(safe))})
    </span>
  );
  if (held?.writing) {
    return (
      <span className="md-link md-link-plain" dir="auto">
        {cleaned || safe} {host}
      </span>
    );
  }
  if (held && !held.givenLinks?.includes(safe)) {
    // (An address without a scheme reads as the words around it, as it was written: it may be a name, `booking.com`.)
    if (safeHref(`http://${cleaned}`) === safe) return <bdi>{cleaned}</bdi>;
    // (A bare address is its own text: said once.)
    const bare = !cleaned || safeHref(cleaned) === safe || linkTextShown(safe) === cleaned;
    return (
      <span className="md-link md-link-plain" dir="auto">
        {bare ? null : `${cleaned} `}
        <span className="md-host" dir="auto">
          {bare ? safe : `(${safe})`}
        </span>
      </span>
    );
  }
  return (
    <span className="md-link" dir="auto">
      <a href={safe} title={safe} target="_blank" rel="noopener noreferrer nofollow" dir="auto">
        {cleaned || safe}
      </a>{" "}
      {host}
    </span>
  );
}

/** A table scrolls sideways inside the bubble. */
function Table({ children }) {
  return (
    <WideTable className="md-table">
      <table>{children}</table>
    </WideTable>
  );
}

/** A link's text: its one child (anything else the check has refused; shown as nothing here). */
const linkText = (node) => (node.children?.length === 1 && typeof node.children[0] === "string" ? node.children[0] : "");

/**
 * A code block's source as a diagram's: the text of its `code`, without the marks of mentionMarks.js (inside code a mention is plain
 * text). Only closed fences keep their language (markdownPipeline.js `closed`): a block still being written has none, so it is code.
 */
function diagramOf(pre) {
  const code = pre.children?.length === 1 && typeof pre.children[0] === "object" && pre.children[0].tag === "code" ? pre.children[0] : null;
  const kind = code ? diagramKind(code.props?.className) : null;
  if (!kind) return null;
  const text = (node) => (node.children ?? []).map((child) => (typeof child === "string" ? child : text(child))).join("");
  return { kind, source: withoutMarks(text(code)) };
}
const isKatexRoot = (node) => node.tag === "span" && (node.props?.className ?? []).some((name) => name === "katex" || name === "katex-display" || name === "katex-error");

/**
 * A text of the tree: its mentions (between the marks the text was sent with, mentionMarks.js) as tags meaning the id of
 * their index in `ids`, and its citations' marks as the links of their index in `cites.list` (cites.jsx, jumping by
 * `cites.onJump`); inside code or maths (`plain`) the marks are only taken out — a mention there is plain text, and a
 * citation there is not shown.
 */
const texts = (text, plain, ids, cites, key) =>
  plain
    ? [withoutMarks(text)]
    : mentionParts(text).flatMap((part, j) => {
        if (typeof part === "string") return [part];
        if (part.cite === undefined) return [createElement(MentionTag, { text: part.text, id: ids[part.index] ?? null })];
        const cite = cites?.list[part.cite];
        return cite ? [createElement(Cite, { key: `${key}-${j}`, cite, onJump: cites.onJump })] : [];
      });

/**
 * A text of a reply still being written, which the next tree may have more of. The words that were there keep their own text node, and what
 * came is a node after it: a node written over loses what the reader has selected in it. A mark that may turn into something (`**`, a
 * backtick, a link's bracket) begins a node of its own, so the words before it keep theirs when it does.
 */
const MAY_TURN = /(?<![*_~`$[|])(?=[*_~`$[|])/;
const GrowingWords = memo(function GrowingWords({ text }) {
  const parts = useRef([]);
  if (parts.current.join("") !== text) {
    let at = 0;
    const kept = [];
    for (const part of parts.current) {
      if (!text.startsWith(part, at)) break;
      kept.push(part);
      at += part.length;
    }
    parts.current = at < text.length ? [...kept, ...text.slice(at).split(MAY_TURN)] : kept;
  }
  return createElement(Fragment, null, ...parts.current);
});

/**
 * One checked element as React's: the app's parts for links, code blocks and tables; classes joined; a cell's alignment;
 * in its text (not in code or a formula) its mentions as tags and what the message cites as links. `end` (null: the text is whole): the
 * block that goes on and the `ref` of its end, `RichTree`'s.
 */
function toElement(node, katex, ids, code = false, cites = null, held = null, end = null) {
  const inKatex = katex || isKatexRoot(node);
  const inCode = code || node.tag === "code" || node.tag === "pre";
  const { className, align, ...rest } = node.props ?? {};
  if (!inKatex && node.tag === "a") return createElement(Link, { href: rest.href, text: linkText(node), held });
  // Only a closed fence has a language. The same block draws a person's and an Agent's message.
  const diagram = !inKatex && node.tag === "pre" ? diagramOf(node) : null;
  if (diagram) return createElement(DiagramBlock, diagram);
  const goesOn = end?.node === node;
  // (Code grows as the one text it is until it is closed; coloured, its pieces are whole.)
  const grows = (words) => end !== null && typeof words === "string" && words.trim() !== "" && !inKatex && (!inCode || (node.tag === "code" && node.children.length === 1));
  const children = (node.children ?? []).flatMap((child, i) => {
    if (typeof child !== "string") return [toElement(child, inKatex, ids, inCode, cites, held, end)];
    // (The parser ends every block of code with a line break: what is written next comes before it.)
    const text = goesOn && inCode && i === node.children.length - 1 ? child.replace(/\n$/, "") : child;
    return texts(text, inKatex || inCode, ids, cites, `c${i}`).map((words) => (grows(words) ? createElement(GrowingWords, { text: words }) : words));
  });
  if (goesOn) children.push(createElement("span", { key: "end", className: "md-grow", ref: end.ref }));
  if (!inKatex && node.tag === "pre") return createElement(CodeBlock, null, ...children);
  if (!inKatex && node.tag === "table") return createElement(Table, null, ...children);
  const props = { ...rest };
  if (className) props.className = className.join(" ");
  if (align) props.style = { textAlign: align };
  if (rest.style) props.style = { ...rest.style };
  return createElement(node.tag, props, ...children);
}

/**
 * A checked tree (markdownTree.js `validateTree`), shown; made again only when the tree, or what its message cites,
 * changes. `mentionIds`: who each marked mention means, by its index; `citeList`: each marked citation, by its index
 * (numbered, cites.jsx `numberedCites`), whose links jump as the message's `CitesContext` says. While its text is still being written,
 * `endNode` is the block that goes on (growingEnd.js), and `endRef` is given the empty place at that block's end — or, without one, the
 * tree's own element: what comes next is put there by the reply being written (AgentText.jsx), and no tree is drawn again for it.
 */
export const RichTree = memo(function RichTree({ tree, mentionIds = [], citeList = [], endNode = null, endRef = null }) {
  const value = useContext(CitesContext);
  const cites = citeList.length > 0 ? { list: citeList, onJump: value?.onJump ?? null } : null;
  const held = value?.plainLinks === true ? value : null;
  const end = endRef ? { node: endNode, ref: endRef } : null;
  return createElement(
    "div",
    { className: "md", ref: endNode ? null : endRef },
    ...tree.flatMap((node, i) => (typeof node === "string" ? texts(node, false, mentionIds, cites, `c${i}`) : [toElement(node, false, mentionIds, false, cites, held, end)])),
  );
});
