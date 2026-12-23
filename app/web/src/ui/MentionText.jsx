// A message's text with its stored mentions shown as tags over their ranges (data/mentions.js): each one the current
// display name of whom it means (`@小助`, follows a rename) on a light tint, with a card on hover or focus (ui/MentionCard.jsx).
// Who a tag means is the stored id; nothing here reads the text to decide it. A screen reader reads a tag as 提到 and
// that name. A mention of someone no longer here keeps the name it was sent with, muted, and has no card.
// In a person's own words the web addresses are links too (`links`, app/shared/addresses.mjs).
import React, { Fragment } from "react";
import { writtenAddresses } from "../../../shared/addresses.mjs";
import { Cite, textPieces } from "./cites.jsx";
import { mentionName, mentionsIn } from "../data/mentions.js";
import { shownName } from "../data/remarks.js";
import { useStore } from "../data/store.jsx";
import { entity, isAgent } from "../state/selectors.js";
import { MentionChip } from "./MentionCard.jsx";

/**
 * One mention: `@` and the current name I am shown for the principal it means (`id`; my 备注名 for them when I gave one, data/remarks.js
 * `shownName` — the message's text, what everyone else reads, keeps their own name) — the reader herself is `mention-self`,
 * on a stronger tint —, read as `提到` and that name. When that principal is not known (gone, no id, or outside the
 * app's store) it shows `text` as it was sent, muted (`mention-gone`), and nothing opens. The hidden words are not
 * selected or copied with the text (styles.css `.mention .sr-only`).
 */
export function MentionTag({ text, id }) {
  const state = useStore()?.state ?? null;
  const known = state && id ? entity(state, id) : null;
  if (!known) {
    return (
      <span className="mention mention-gone">
        <span aria-hidden="true">{text}</span>
        <span className="sr-only">{`提到 ${mentionName(text)}`}</span>
      </span>
    );
  }
  // (A selection of it — copied or dragged out — carries their own name, what everyone else reads: never my 备注名.)
  return <MentionChip id={id} spoken={`提到 ${known.name}`} shown={`@${shownName(known)}`} copied={`@${known.displayName || known.name}`} agent={isAgent(state, id)} />;
}

/** Whether an address shows the very host it opens: not one spelled with the look-alikes of another script. */
const showsItsHost = (shown, href) => shown.replace(/^https?:\/\//i, "").split(/[/?#:]/, 1)[0].toLowerCase() === new URL(href).hostname;

/**
 * A person's words with every web address in them, `https://` before it or not, as a link in a new tab. The words stay as they were
 * typed and no host is written beside them as in an Agent's reply, so an address is a link only where what is read is where it goes.
 */
function linked(text) {
  const found = writtenAddresses(text).filter(({ at, length, href }) => showsItsHost(text.slice(at, at + length), href));
  if (found.length === 0) return text;
  return [
    ...found.flatMap(({ at, length, href }, i) => {
      const before = i === 0 ? 0 : found[i - 1].at + found[i - 1].length;
      return [
        text.slice(before, at),
        <a key={at} className="said-link" href={href} title={href} target="_blank" rel="noopener noreferrer nofollow" dir="ltr">
          {text.slice(at, at + length)}
        </a>,
      ];
    }),
    text.slice(found.at(-1).at + found.at(-1).length),
  ];
}

/**
 * `text` with `mentions` (`[{id, start, length}]`, stored with the message) as tags and, for an Agent's reply, its
 * `cites` (numbered, ui/cites.jsx `numberedCites`: places in the same text) as links that `onJump`; plain text without any.
 * `links`: these are a person's words, whose addresses can be tapped. (An Agent's become links in its Markdown, by what its run was given.)
 */
export function MentionText({ text, mentions, cites = null, onJump = null, links = false }) {
  const tags = Array.isArray(mentions) ? mentionsIn(text, mentions) : [];
  const cited = Array.isArray(cites) ? cites : [];
  const words = (part) => (links ? linked(part) : part);
  if (tags.length === 0 && cited.length === 0) return words(text ?? "");
  return textPieces(text, tags, cited).map((part, i) =>
    typeof part === "string" ? (
      <Fragment key={i}>{words(part)}</Fragment>
    ) : part.mention ? (
      <MentionTag key={i} text={part.text} id={part.mention.id} />
    ) : (
      <Cite key={i} cite={part.cite} onJump={onJump} />
    ),
  );
}
