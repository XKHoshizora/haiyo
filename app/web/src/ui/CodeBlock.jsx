// A block of code as a message shows it, and its 复制: an Agent's rendered text (ui/Markdown.jsx) and a diagram shown as its source
// (ui/DiagramBlock.jsx) draw it the same way. The block scrolls sideways inside the bubble.
import React, { useEffect, useRef, useState } from "react";

/**
 * `[copied, copy]`: `copy(text)` puts the text on the clipboard; `copied` says so for a moment after. A refused clipboard, or none, fails
 * quietly: nothing to say.
 */
export function useCopy() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      /* no clipboard here, or refused: nothing to say */
    }
  };
  return [copied, copy];
}

/** 复制 as a small button of its own (a diagram's, under it): it copies `text`. */
export function CopyButton({ text }) {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className="btn btn-sm" onClick={() => copy(text)}>
      {copied ? "已复制" : "复制"}
    </button>
  );
}

/** A code block: scrolls sideways inside the bubble, with 复制 over its corner (`copy` false: a diagram's source, whose 复制 is under it). */
export function CodeBlock({ children, copy: withCopy = true }) {
  const pre = useRef(null);
  const [copied, copy] = useCopy();
  return (
    <div className="md-code">
      <pre ref={pre}>{children}</pre>
      {withCopy && (
        <button type="button" className="btn btn-sm md-copy" onClick={() => copy(pre.current?.textContent ?? "")}>
          {copied ? "已复制" : "复制"}
        </button>
      )}
    </div>
  );
}
