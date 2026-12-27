// An Agent's text in its bubble, stored or being written. It is shown as plain text at once (as a person's message is;
// a reply being written in its own bubble is revealed a little at every frame instead, ui/reveal.js),
// and as Markdown once the Markdown worker's tree for it has come back and been checked (markdownClient.js): no
// spinner, nothing moves but the change from plain to rich. Nothing here parses, typesets or highlights. Shown plain:
// while the tree is coming; for a text not near the visible part of its conversation, or pushed out of the
// conversation's element budget (markdownView.jsx); with a note, for a text too complex or too slow to render; without
// one, where there is no worker. A tree the client already holds (the conversation was open before) is no different
// from one the worker has yet to make: the text mounts plain, its tree is taken only once it is near, and every tree is
// shown at an animation frame, a few per frame (markdownView.jsx `inFrame`). Only the message that takes the place of the bubble it
// was written in goes on from what that showed, and what is selected there stays so (`view.writing`). Bidirectional controls are taken
// out of the text before it is shown either way.
import React, { Suspense, memo, use, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { displayFences } from "../../../shared/display-fences.mjs";
import { CardMotion, CardPlaceholder } from "./DisplayCards.jsx";
import { ChunkBoundary } from "./ChunkBoundary.jsx";
import { CitesContext, numberedCites } from "./cites.jsx";
import { addressRanges, mentionsIn, outsideAddresses } from "../data/mentions.js";
import { growingEnd, settled, splitRest } from "./growingEnd.js";
import { selectAgain, selectionIn } from "./keepSelection.js";
import { markMentions, withoutMarks, withoutMarksKeeping } from "./mentionMarks.js";
import { MentionText } from "./MentionText.jsx";
import { DEADLINE_MS, DROPPED, markdownClient, withNote } from "./markdownClient.js";
import { withoutBidiControls } from "./markdownRules.js";
import { inFrame, useMarkdownView } from "./markdownView.jsx";
import { useReveal } from "./reveal.js";
import { PlainWithNote, SLOW_TEXT_NOTE } from "./slowTexts.jsx";

/** A reply being written asks for its tree at most this often, in milliseconds. */
export const STREAM_EVERY_MS = 300;
/** Words that wait for the next tree (`splitRest`) wait this long at most, in milliseconds: one that comes in time is there by then. */
const HOLD_MS = STREAM_EVERY_MS + DEADLINE_MS + 50;
/** Late answers in a row after which the rest of a reply being written stays plain. */
const STREAM_LATE_MAX = 2;

/** The chunk that shows a tree (ui/Markdown.jsx), asked for the first time a tree is asked for, then kept. */
let markdownChunk = null;

/**
 * Starts loading the chunk that shows trees (once) and returns it; `use` reads it at once when it has arrived. A chunk
 * that could not be loaded is not asked for again (a stale tab reloads itself: staleChunk.js). `load`: tests.
 */
export function loadMarkdown(load = () => import("./Markdown.jsx")) {
  if (!markdownChunk) {
    const chunk = Object.assign(load(), { status: "pending" });
    chunk.then(
      (value) => {
        Object.assign(chunk, { status: "fulfilled", value });
      },
      (reason) => {
        Object.assign(chunk, { status: "rejected", reason });
      },
    );
    markdownChunk = chunk;
  }
  return markdownChunk;
}

/** The tree, once its chunk is here (suspends until then); says when it is shown (its height changed). */
function LoadedTree({ tree, view, mentionIds, citeList, endNode, endRef }) {
  const { RichTree } = use(loadMarkdown());
  useLayoutEffect(() => view.changed(), [view, tree]);
  return <RichTree tree={tree} mentionIds={mentionIds} citeList={citeList} endNode={endNode} endRef={endRef} />;
}

/**
 * A checked tree shown, or `plain` while its chunk loads, if it cannot be loaded, or if showing it fails. `mentionIds`:
 * who each marked mention means, by its index; `citeList`: each marked citation, by its index (mentionMarks.js); `endNode`, `endRef`:
 * of a text still being written (`useRest`).
 */
function Rich({ tree, plain, view, mentionIds = NO_IDS, citeList = NO_IDS, endNode = null, endRef = null }) {
  if (markdownChunk?.status === "rejected") return plain;
  return (
    <ChunkBoundary fallback={plain} resetKey={tree}>
      <Suspense fallback={plain}>
        <LoadedTree tree={tree} view={view} mentionIds={mentionIds} citeList={citeList} endNode={endNode} endRef={endRef} />
      </Suspense>
    </ChunkBoundary>
  );
}
const NO_IDS = Object.freeze([]);

/**
 * `cites` (places in `text`) that may be shown in it: none inside an address or at either end of one — its mark would land
 * in the link, or keep it from being one, as a mention's would (mentionMarks.js), and the plain text shows what the
 * rendered one does — and one inside a mention (`tags`) moved to its end, so that no mark ever lands between a mention's.
 */
function shownCites(text, cites, tags) {
  if (cites.length === 0) return cites;
  const addresses = addressRanges(text, tags.map((t) => [t.start, t.start + t.length]));
  return cites
    .filter((c) => !addresses.some(([a, b]) => c.at >= a && c.at <= b))
    .map((c) => {
      const inside = tags.find((t) => c.at > t.start && c.at < t.start + t.length);
      return inside ? { ...c, at: inside.start + inside.length } : c;
    });
}

/** Tells the view when what a text shows changes kind (plain, with the note, rich): its height may have changed. */
function useShownKind(view, kind) {
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) first.current = false;
    else view.changed();
  }, [view, kind]);
}

/** A plain result as shown: the text (`plain`, its mentions as tags and its citations as links), with the note when it was too complex or too slow. */
const plainOf = (plain, result) => (withNote(result) ? <PlainWithNote text={plain} /> : plain);

/**
 * Shows `rendered` elements of a tree if the conversation's budget allows (it may push others far from view back to
 * plain), until the tree changes, the text goes, or this text is pushed back itself; asks again when it comes near.
 * `framed`: the budget is asked at an animation frame, in the frame's turn (a stored text turning rich); otherwise at
 * once (a reply being written, whose trees are taken at a frame already and replace one another without a gap). Returns the result
 * whose tree may be shown, or null: `result` — or, for the one render in which a new `result` has not asked yet, the one before it.
 * `turning()` is called right before another tree takes the place of what is shown.
 */
function useBudget(view, host, result, epoch, framed, turning = null) {
  const [grantedFor, setGrantedFor] = useState(null);
  /** The ticket of the tree shown (or refused) now. */
  const ticket = useRef(null);
  useLayoutEffect(
    () => () => {
      ticket.current?.release();
      ticket.current = null;
    },
    [view, host, result],
  );
  useLayoutEffect(() => {
    if (!result?.tree || ticket.current?.granted) return undefined;
    const claim = () => {
      turning?.();
      ticket.current = view.claim(host.current, result.rendered, () => setGrantedFor(null));
      setGrantedFor(ticket.current.granted ? result : null);
    };
    if (framed) return inFrame(result.elements, () => view.distance(host.current), claim);
    claim();
    return undefined;
  }, [view, host, result, epoch, framed]);
  return grantedFor;
}

/** Whether the element is near the visible part of its conversation; `epoch` counts its comings near. */
function useNear(view, host, id) {
  const [near, setNear] = useState(false);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    let was = false;
    return view.watch(host.current, id, (now) => {
      if (now && !was) setEpoch((n) => n + 1);
      was = now;
      setNear(now);
    });
  }, [view, host, id]);
  return { near, epoch };
}

/** What is known of a text without its tree: that it is shown plain (too long, slow before, no workers), or nothing. */
const plainKnown = (client, text) => {
  const known = client.peek(text);
  return known?.plain ? known : null;
};

/**
 * The text of an Agent's stored message. `id`: the message's (where the browser cannot tell what is near, the newest
 * Agent texts are). Asked for once near — of the worker or of the answers the client has kept, alike; once rich it
 * stays rich while shown (unless the budget pushes it back). `mentions`: its stored mentions (ranges of `text`), shown
 * as tags — plain, and in the rich tree, where the worker is asked for the text with each mention between two marks
 * (mentionMarks.js; Markdown.jsx turns them into tags, and inside code into nothing: plain text there). Its citations
 * (places in `text`, from the message's `CitesContext`, cites.jsx) are shown as links where they stand, the same ways.
 * `readable` false: the text is Markdown nobody wrote (a Word file's, ui/FileViewer.jsx); while its tree is coming nothing stands there.
 */
export const AgentText = memo(function AgentText({ text, id = null, mentions = null, readable = true }) {
  const cited = useContext(CitesContext);
  const cites = cited?.cites ?? NO_IDS;
  // The mentions and citations, as a key that stays the same while they do (the message's view is made again at every change).
  const key = Array.isArray(mentions) ? mentions.map((m) => `${m?.id}:${m?.start}:${m?.length}`).join(",") : "";
  const citeKey = cites.map((c) => `${c.at}:${c.conversationId}:${c.seq}:${c.url ?? ""}`).join(",");
  // Any mark of mentionMarks.js the text holds itself is taken out, the mentions and citations moved onto what is left
  // (only marks put in here make a tag or a link, M-1; a forged one hides only itself, fix round 2 M-4); then
  // bidirectional controls. (The service keeps none of those in a reply: when it took any out, neither is shown.)
  const unmarked = useMemo(() => withoutMarksKeeping(text, mentions, cites), [text, key, citeKey]);
  const shown = useMemo(() => withoutBidiControls(unmarked.text), [unmarked]);
  // (None inside an address, in the plain text as in the rendered one: tidy round, m-10.)
  const tags = useMemo(() => (shown === unmarked.text ? outsideAddresses(shown, mentionsIn(shown, unmarked.mentions)) : []), [shown, unmarked]);
  const links = useMemo(() => (shown === unmarked.text ? numberedCites(shownCites(shown, unmarked.cites, tags)) : NO_IDS), [shown, unmarked, tags]);
  const asked = useMemo(() => markMentions(shown, tags, links), [shown, tags, links]);
  const mentionIds = useMemo(() => tags.map((t) => t.id), [tags]);
  // Plain: its mentions as tags, and its citations as links; rich, the tree does the same.
  const plain = <MentionText text={shown} mentions={tags} cites={links} onJump={cited?.onJump ?? null} />;
  const client = markdownClient();
  const view = useMarkdownView();
  const host = useRef(null);
  const { near, epoch } = useNear(view, host, id);
  // The stored bubble mounts before the streaming one is removed. Keep the last checked tree and its
  // plain tail in place until the stored text (now with mentions and citations) has its own answer.
  const arrival = useContext(CardMotion);
  const [live] = useState(() => (view.writing && id !== null && id === view.heir && shown.trimStart().startsWith(view.writing.text.trim()) ? view.writing : null));
  const goesOn = live !== null && (live.cards || live.result !== null);
  const [held, setHeld] = useState(() => ({ text: asked, result: plainKnown(client, asked) }));
  const streamMotion = goesOn ? live.motion : null;
  const result = held.text === asked ? held.result : null;

  useEffect(() => {
    if (result?.reason === "unavailable" && near) {
      // (Plain only because no worker came: asked again when one may be tried.)
      const timer = setTimeout(() => setHeld({ text: asked, result: null }), client.retryIn);
      return () => clearTimeout(timer);
    }
    if (result) return undefined;
    const now = plainKnown(client, asked);
    if (now) {
      setHeld({ text: asked, result: now });
      return undefined;
    }
    if (!near) return undefined;
    loadMarkdown();
    let wanted = true;
    client.request(asked, { wanted: () => wanted, priority: () => view.distance(host.current) }).then((answer) => {
      if (wanted && answer !== DROPPED) setHeld({ text: asked, result: answer });
    });
    return () => {
      wanted = false;
    };
  }, [client, view, asked, near, result]);

  // What the reader had selected in the bubble stays selected here, and once more when the text's own tree comes.
  const picked = useRef(null);
  useLayoutEffect(() => {
    // (Once all that follows from this commit is drawn, before it is painted.)
    if (live) queueMicrotask(() => selectAgain(host.current, live.selection));
  }, [live]);
  const asking = result ?? (goesOn && held.text === asked ? live.result : null);
  const turning = live ? () => (picked.current = result ? selectionIn(host.current) : null) : null;
  const grantedFor = useBudget(view, host, asking, epoch, !streamMotion, turning);
  // (For the one render in which its own tree has not asked for its room yet, which is never painted, the bubble's stays.)
  const prior = goesOn && held.text === asked && (!result || (result.tree && grantedFor !== null && grantedFor === live.result)) ? live : null;
  const granted = Boolean(grantedFor?.tree) && grantedFor === (prior ? prior.result : asking);
  useLayoutEffect(() => {
    selectAgain(host.current, picked.current);
    picked.current = null;
  }, [grantedFor]);
  const written = shown.trimStart();
  const cards = useMemo(() => (prior ? [...displayFences(written, { includeOpen: true })] : NO_IDS), [prior, written]);
  const rest = useRest(prior && granted ? prior.result.tree : null, prior?.prefix.trimStart() ?? "", written, written.length, 0, cards);
  // A stored card or diagram is plain text until the worker has answered (a chat just opened, a message scrolled near).
  // Its source would flash where the card is about to be: hold the card's place instead, as while it streamed.
  const fenced = useMemo(() => displayFences(shown).next().done !== true, [shown]);
  const meanwhile = readable ? plain : null;
  let body = fenced && !result?.plain ? <StreamTail source={shown} /> : meanwhile;
  let kind = "plain";
  if (prior && granted) {
    body = (
      <>
        <Rich tree={prior.result.tree} plain={<StreamTail source={prior.prefix} />} view={view} endNode={rest.endNode} endRef={rest.endRef} />
        {rest.goesOn}
        <StreamTail source={written} from={rest.after} fences={cards} />
      </>
    );
    kind = "rich";
  } else if (prior) {
    // A short reply can be posted before the first card has even reached the worker.
    body = <StreamTail source={shown} />;
  } else if (result?.plain) {
    body = plainOf(plain, result);
    kind = withNote(result) ? "note" : "plain";
  } else if (result?.tree && granted) {
    body = <Rich tree={result.tree} plain={meanwhile} view={view} mentionIds={mentionIds} citeList={links} />;
    kind = "rich";
  }
  useShownKind(view, kind);
  return (
    <div className="md-text" ref={host}>
      <CardMotion.Provider value={streamMotion ?? arrival}>{body}</CardMotion.Provider>
    </div>
  );
});

/**
 * Which text this is: the same number while each text extends the one before (a reply growing by its pieces), the
 * next one when it does not. Checked once per new text, never per frame.
 */
function useEpoch(text) {
  const held = useRef({ text: "", epoch: 0 });
  return useMemo(() => {
    const prev = held.current;
    if (text === prev.text) return prev.epoch;
    const epoch = text.startsWith(prev.text) ? prev.epoch : prev.epoch + 1;
    held.current = { text, epoch };
    return epoch;
  }, [text]);
}

/**
 * The first `taken` characters of `node` (the newest words of a reply being written, in the place its tree keeps for them) stand in the tree
 * now, right before that place. A selection that begins or ends in them is moved there with them: left behind, it would take in all that is
 * written after.
 */
function moveSelection(node, taken) {
  const words = node.parentNode.parentNode.previousSibling;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = document.getSelection();
  if (words?.nodeType !== Node.TEXT_NODE || !words.data.endsWith(node.data.slice(0, taken))) return;
  const moved = (at, offset) => (at === node && offset <= taken ? [words, words.length - taken + offset] : [at, offset]);
  if (anchorNode === node || focusNode === node) document.getSelection().setBaseAndExtent(...moved(anchorNode, anchorOffset), ...moved(focusNode, focusOffset));
}

/**
 * `source` from `from` to `to`, as one text node this keeps itself: while the text is the same (`epoch`) and only grows
 * at its end, what was added is appended to the node (work for the characters added, however long the text is); any
 * other change sets the node's text once.
 */
function PlainTail({ source, from, to, epoch }) {
  const host = useRef(null);
  const held = useRef(null);
  useLayoutEffect(() => {
    const span = host.current;
    let node = span.firstChild;
    if (!node) node = span.appendChild(document.createTextNode(""));
    const h = held.current;
    if (h && h.epoch === epoch && h.from === from && to >= h.to) {
      if (to > h.to) node.appendData(source.slice(h.to, to));
    } else {
      // What the tree took is cut off, not written over: words selected in the rest stay so.
      if (h && h.epoch === epoch && from > h.from && from <= h.to && to >= h.to) {
        moveSelection(node, from - h.from);
        node.deleteData(0, from - h.from);
        node.appendData(source.slice(h.to, to));
      } else node.data = source.slice(from, to);
    }
    held.current = { epoch, from, to };
  }, [source, from, to, epoch]);
  return <span ref={host} />;
}

// A fence can open and close entirely between two worker answers. Cover it from the first
// visible piece until the checked tree takes its place, including during the handover to history.
function StreamTail({ source, from = 0, to = source.length, epoch = 0, fences = displayFences(source, { includeOpen: true }) }) {
  const parts = [];
  let at = from;
  for (const { start, end, label } of fences) {
    if (start >= to) break;
    if (end !== null && end <= at) continue;
    if (at < start) parts.push(<PlainTail key={at} source={source} from={at} to={start} epoch={epoch} />);
    parts.push(<CardPlaceholder key={`card-${start}`} label={label} />);
    at = end ?? to;
  }
  if (at < to) parts.push(<PlainTail key={at} source={source} from={at} to={to} epoch={epoch} />);
  return parts;
}

/**
 * What of `source` (up to `to`) comes after a drawn `tree`, made of its beginning (`text`; both null and "": none is drawn): `goesOn`, the
 * words that go on in the tree's last block, put into the place the tree keeps for them there (`endNode`, `endRef`: `Rich`'s) — nothing of
 * the tree is drawn again for them, and it stays there when there are none: a selection may end in it —, and `after`, where what comes under the tree begins (what is in neither waits for the next
 * tree: growingEnd.js — HOLD_MS after this one at the latest it is shown as it was written, whether the next one came or not). While the tree is not in the page (its chunk is on its way, or could not be loaded: its text is there plain) everything comes right after it, but for the rows of a table, which wait here too.
 */
function useRest(tree, text, source, to, epoch = 0, fences = NO_IDS) {
  const [place, setPlace] = useState(null);
  const end = useMemo(() => (tree ? growingEnd(tree, text) : null), [tree, text]);
  // (The one place where words are held back, so the one that lets them go: nothing else has to happen for it.)
  const [waited, setWaited] = useState(null);
  const rest = tree && (place || end?.node === null) ? splitRest(end, source, text.length, to, fences, waited !== tree) : { after: text.length };
  useEffect(() => {
    if (!rest.held) return undefined;
    const timer = setTimeout(() => setWaited(tree), HOLD_MS);
    return () => clearTimeout(timer);
  }, [tree, rest.held]);
  return {
    endNode: end?.node ?? null,
    endRef: setPlace,
    goesOn: end?.node && place ? createPortal(<PlainTail source={source} from={rest.from} to={rest.until} epoch={epoch} />, place, "goes-on") : null,
    after: rest.after,
  };
}

/**
 * A text that grows by its pieces (the thinking of a reply being written), shown as PlainTail shows the end of a
 * reply: what was added is appended to its one text node; any other change sets it once.
 */
export function GrowingText({ text }) {
  const epoch = useEpoch(text);
  return <PlainTail source={text} from={0} to={text.length} epoch={epoch} />;
}

/** A taken tree, shown again only when it changes (not at every frame of a reply being revealed). */
const StreamRich = memo(function StreamRich({ current, view, endNode, endRef }) {
  return <Rich tree={current.result.tree} plain={<StreamTail source={current.text} />} view={view} endNode={endNode} endRef={endRef} />;
});

/**
 * The text of a reply being written. Without `paced` every piece is shown at once; with it, a prefix of the text
 * received that grows at every frame (ui/reveal.js: `ended` — nothing more will come, the rest within `endWithin` ms;
 * `all` — everything received now; `resumeAt` — how far it had got before it was made again, shown at once), with
 * `placeholder` shown until its first characters; `onShown(upTo, length)` is told how far it has got whenever that
 * changes. The tree is asked for what is shown,
 * at most every STREAM_EVERY_MS, one request at a time, and is shown at an animation frame, like every tree. A tree is
 * taken only if what is shown still is the text it was made for — unpaced, unchanged; paced, the same text grown by
 * the frames since (any other text is a stale tree, dropped). Until the next tree, what is shown after the taken one
 * goes on where that one ends, plain (`useRest`). After STREAM_LATE_MAX late answers in a row the rest of the reply is plain (with the note).
 * The stored message that replaces this goes on from the last tree taken here (`view.writing`), until it has its own.
 */
export function StreamingAgentText({ text, paced = false, ended = false, endWithin = undefined, all = false, resumeAt = 0, placeholder = null, onShown = null }) {
  // (Any mark of mentionMarks.js the text holds itself is taken out: a reply being written has no stored mention, M-1.)
  const received = useMemo(() => withoutMarks(withoutBidiControls(text)), [text]);
  const epoch = useEpoch(received);
  const upTo = useReveal(received, epoch, { paced, ended, endWithin, all, resumeAt });
  // Scan once per arrival, not on every reveal frame. The worker strips the language of open
  // fences, so only ask it for the prefix before the one still being revealed.
  const finished = (ended || all) && upTo === received.length;
  const fences = useMemo(() => [...displayFences(received, { includeOpen: !finished })], [received, finished]);
  const pending = fences.find(({ start, end }) => start < upTo && (end === null || end > upTo));
  const shown = received.slice(0, pending?.start ?? upTo);
  const client = markdownClient();
  const view = useMarkdownView();
  const host = useRef(null);
  const latest = useRef(shown);
  latest.current = shown;
  const [motion] = useState(() => new Set());
  const [taken, setTaken] = useState(null);
  const [plainRest, setPlainRest] = useState(false);
  const run = useRef(null);
  run.current ??= { mounted: true, asking: false, cooling: false, again: false, late: 0, stopped: false, asked: null, timer: null, leave: null, epoch };
  run.current.epoch = epoch;

  useEffect(() => {
    const r = run.current;
    r.mounted = true;
    return () => {
      r.mounted = false;
      clearTimeout(r.timer);
      r.leave?.();
    };
  }, []);

  useEffect(() => {
    const r = run.current;
    const ask = () => {
      if (!r.mounted || r.stopped) return;
      if (r.asking || r.cooling) {
        r.again = true;
        return;
      }
      const asked = settled(latest.current);
      if (asked === r.asked || asked === "") return;
      const askedIn = r.epoch;
      Object.assign(r, { asking: true, cooling: true, again: false, asked });
      r.timer = setTimeout(() => {
        r.cooling = false;
        if (r.again) ask();
      }, STREAM_EVERY_MS);
      loadMarkdown();
      // (Paced, what is shown grows at every frame: the same text grown is still this one.)
      const current = paced ? () => r.epoch === askedIn && latest.current.length >= asked.length : () => settled(latest.current) === asked;
      const wanted = () => r.mounted && current();
      client.request(asked, { wanted, priority: () => -1, remember: false }).then((answer) => {
        r.asking = false;
        if (!r.mounted) return;
        const late = answer !== DROPPED && answer.plain === true && answer.reason === "slow";
        if (answer === DROPPED) {
          r.asked = null;
          r.again = true;
        } else if (late) {
          r.late += 1;
          if (r.late >= STREAM_LATE_MAX) {
            r.stopped = true;
            setPlainRest(true);
            return;
          }
        } else {
          r.late = 0;
          // Taken only if what is shown is still the text it was made for (a stale tree is dropped). A tree is shown
          // at a frame; what has come by then is shown after it, plain, like everything after a taken tree.
          r.leave?.();
          r.leave = null;
          const still = paced ? () => r.epoch === askedIn : () => latest.current.startsWith(asked);
          const take = () => {
            if (r.mounted && still()) setTaken({ text: asked, result: answer, epoch: askedIn });
          };
          if (current() && answer.tree) r.leave = inFrame(answer.elements, () => view.distance(host.current), take);
          else if (current()) take();
        }
        if (r.again && !r.cooling) ask();
      });
    };
    ask();
  }, [client, view, shown, paced]);

  // (What is shown extends the taken text while it is the same text: no comparison of the texts here, at every frame.)
  const current = taken && taken.epoch === epoch && taken.text.length <= shown.length ? taken : null;
  const grantedFor = useBudget(view, host, current?.result ?? null, 0, false);
  // A tree asks for its room once it is rendered. For that one render, which is never painted, the tree before it stays: taken down, every
  // element of the reply would be made again at each tree, and what the reader has selected in it would be gone.
  const before = useRef(null);
  const drawn = current?.result.tree ? [current, before.current].find((t) => t?.epoch === epoch && t.result === grantedFor) ?? null : null;
  useLayoutEffect(() => {
    before.current = current;
  }, [current]);
  // A reply being revealed grows at every frame: the list keeps it in view as it grows (once per frame at most).
  const grown = useRef(upTo);
  useLayoutEffect(() => {
    if (paced && grown.current !== upTo) view.changed();
    grown.current = upTo;
  }, [view, paced, upTo]);
  const told = useRef(onShown);
  told.current = onShown;
  useLayoutEffect(() => {
    told.current?.(upTo, received.length);
  }, [upTo, received.length]);

  const tree = plainRest ? null : drawn?.result.tree ?? null;
  // If the worker has given up, closed blocks get the same plain fallback as the rest of the text.
  const previews = plainRest || current?.result.plain ? (pending ? [pending] : []) : fences;
  const rest = useRest(tree, tree ? drawn.text : "", received, upTo, epoch, previews);
  let rich = null;
  let note = false;
  let kind = "plain";
  if (plainRest) {
    note = true;
    kind = "note";
  } else if (current?.result.plain) {
    note = withNote(current.result);
    kind = note ? "note" : "plain";
  } else if (tree) {
    rich = <StreamRich key="rich" current={drawn} view={view} endNode={rest.endNode} endRef={rest.endRef} />;
    kind = "rich";
  }
  useShownKind(view, kind);
  const showingCards = previews[0]?.start < upTo;
  // This belongs only to the active stream in this view. Leaving it removes the handover immediately. (What is selected goes with it: read
  // before the bubble's nodes are taken out, for the stored message drawn in this very moment.)
  useLayoutEffect(
    () => () => {
      if (view.writing) view.writing.selection = selectionIn(host.current);
    },
    [view],
  );
  useLayoutEffect(() => {
    if (upTo === 0) return undefined;
    view.writing = { text: received, prefix: drawn?.text ?? "", result: drawn?.result ?? null, cards: showingCards, motion, selection: null };
    return () => { delete view.writing; };
  }, [view, drawn, motion, received, showingCards, upTo === 0]);
  const waiting = upTo === 0 && placeholder !== null;
  return (
    <div className="md-text" ref={host}>
      {waiting
        ? placeholder
        : [
            <CardMotion.Provider key="cards" value={motion}>{rich}</CardMotion.Provider>,
            rest.goesOn,
            <StreamTail key="tail" source={received} from={rest.after} to={upTo} epoch={epoch} fences={previews} />,
            note ? (
              <span key="note" className="md-note">
                {SLOW_TEXT_NOTE}
              </span>
            ) : null,
          ]}
    </div>
  );
}
