// The place up to which the Agent remembers the gist. Nothing is folded out of the history: even while the bubbles
// draw together the list has exactly the same rows at the same places. Only the caller knows whether this is the
// owner's chat and where the line goes. There is no view of the gist to open from here.
import React, { useEffect, useLayoutEffect, useRef } from "react";
import { useMediaQuery } from "../ui/pointer.js";

/** A child of the message list. `state`: working, then done (or the line goes away). Only the working words are
 * announced: one piece of text, never written again for a pulse of the mark or a pass of the light. */
export function GistDivider({ state, agentName, ref }) {
  const working = state === "working";
  const own = useRef(null);
  // The line takes room of its own (styles.css). What the person is reading — the messages after it, down to the newest —
  // stays where it is: the room opens upwards, by moving the scroll as much as the line added, before the first paint with
  // it, and back when it goes away. Nothing moves when the list is too short to scroll.
  useLayoutEffect(() => openRoom(own.current), []);
  const both = (node) => {
    own.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };
  return (
    <li ref={both} className="gist-divider" role={working ? "status" : undefined} aria-live={working ? "polite" : undefined}>
      <i className="gist-rail" aria-hidden="true" />
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="12" cy="12" r="2.4" />
        {working && (
          <g>
            <circle cx="12" cy="2.5" r="1.4" />
            <circle cx="21.5" cy="12" r="1.4" />
            <circle cx="12" cy="21.5" r="1.4" />
            <circle cx="2.5" cy="12" r="1.4" />
          </g>
        )}
      </svg>
      <span className="gist-words">{working ? "正在整理前面的对话" : <>前面的对话，<bdi>{agentName}</bdi> 已经整理好啦</>}</span>
      <i className="gist-rail" aria-hidden="true" />
    </li>
  );
}

/** The part of the list in sight. A row cut by either edge counts, one just touching it does not. */
function inSight(list) {
  const box = list.getBoundingClientRect();
  const top = Math.max(0, box.top);
  const bottom = Math.min(window.innerHeight, box.bottom);
  return (row) => {
    const rect = row.getBoundingClientRect();
    return Math.min(bottom, rect.bottom) > Math.max(top, rect.top);
  };
}

// The band belongs to the line, outside the flow, clipped by the list. Its two ends are the part of the gathered
// rows still in sight when it sets out: even if the line itself is below the screen the pass takes just 600 ms.
function pass(list, divider, rows) {
  const visible = rows.filter(inSight(list));
  if (!visible.length) return null;
  const box = list.getBoundingClientRect();
  const at = divider.getBoundingClientRect().top;
  const start = Math.min(box.bottom, window.innerHeight, at);
  const end = Math.max(0, box.top, visible.at(-1).getBoundingClientRect().top);
  const band = document.createElement("i");
  band.className = "gist-band";
  band.setAttribute("aria-hidden", "true");
  band.style.setProperty("--gist-from", `${start - at}px`);
  band.style.setProperty("--gist-to", `${Math.min(start, end + 56) - at}px`);
  divider.append(band);
  return band;
}

// Once the caller takes away a failed line React no longer owns a row there. Let just its ink fade in the same
// gap, silent from the first instant. Closing the conversation leaves no list to paint into.
function fade(list, divider, next) {
  if (!list.isConnected || (next && next.parentElement !== list)) return;
  const ink = divider.cloneNode(true);
  ink.removeAttribute("role");
  ink.removeAttribute("aria-live");
  ink.setAttribute("aria-hidden", "true");
  ink.classList.add("gist-leaving");
  list.insertBefore(ink, next);
  const close = openRoom(ink);
  setTimeout(() => {
    close?.();
    ink.remove();
  }, 240);
}

/**
 * `list` and `divider` are the two elements (callback refs can put them in state). One pass per working line,
 * however long it takes. The siblings before it are in history order already: walk backwards over actual messages,
 * skipping system lines, whispers and the bubble still being written. Take no new rows with us if the person scrolls.
 * The line can also leave the window of history before the activity changes, so watch for its removal alone.
 */
export function useGistFold(list, divider, state) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  useEffect(() => {
    if (state !== "working" || reduced || !list || divider?.parentElement !== list) return undefined;
    const next = divider.nextElementSibling;
    const timers = [];
    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    const gathered = [];
    let band = null;
    let stopped = false;
    later(() => {
      const visible = inSight(list);
      const rows = [];
      for (let row = divider.previousElementSibling; row; row = row.previousElementSibling) {
        if (row.matches(".msg[data-msg]") && visible(row)) rows.push(row);
      }
      rows.forEach((row, i) => {
        const fold = () => {
          if (row.parentElement !== list || !inSight(list)(row)) return;
          row.classList.add("gist-fold");
          gathered.push(row);
        };
        if (i === 0) fold();
        else later(fold, 40 * i);
      });
    }, 240);
    later(() => {
      band = pass(list, divider, gathered);
      if (band) later(() => band.remove(), 600);
    }, 500);

    const observer = new MutationObserver(() => {
      if (divider.parentElement !== list) stop();
    });
    observer.observe(list, { childList: true });
    function stop() {
      if (stopped) return;
      stopped = true;
      observer.disconnect();
      timers.forEach(clearTimeout);
      band?.remove();
      for (const row of gathered) row.classList.replace("gist-fold", "gist-back");
      // Only these rows need the way back. Ordinary messages must never inherit a transition from thinking back.
      if (gathered.length) setTimeout(() => gathered.forEach((row) => row.classList.remove("gist-back")), 300);
      if (divider.parentElement !== list) fade(list, divider, next);
    }
    return stop;
  }, [list, divider, state, reduced]);
}

/**
 * Moves the scroll by the room `line` (just put into the list) added, so the rows after it stay where they are; gives
 * back the way to undo it for when the line is taken away. Nothing when no ancestor scrolls or the line added no room.
 */
function openRoom(line) {
  const scroller = scrollerOf(line);
  if (!line || !scroller) return undefined;
  const before = line.previousElementSibling;
  const after = line.nextElementSibling;
  // What it added: from the end of the row before it to the start of the row after it, less the gap they had alone.
  const added = before && after ? after.getBoundingClientRect().top - before.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(line.parentElement).rowGap) || 0) : 0;
  if (added <= 0) return undefined;
  scroller.scrollTop += added;
  return () => {
    scroller.scrollTop -= added;
  };
}

/** The nearest ancestor that scrolls up and down (the chat's list or what holds it); null when none does. */
function scrollerOf(node) {
  for (let el = node?.parentElement; el; el = el.parentElement) {
    const flow = getComputedStyle(el).overflowY;
    if ((flow === "auto" || flow === "scroll") && el.scrollHeight > el.clientHeight) return el;
  }
  return null;
}
