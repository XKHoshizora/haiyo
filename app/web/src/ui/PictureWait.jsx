// While an Agent draws a picture (pictures in chat), the place the picture will land: a box of the site picture's shape with the
// drawing's loader in it (ui/AiImageLoader.jsx: dots rising into a floating cloud), and under it the drawing's stage, the reply's own
// status line (ui/AiTypingIndicator.jsx; pages/AgentChatBits.jsx says which and when; the box stays once the picture is made, and fades
// away when the drawing ends without one). When the reply lands with its picture, the picture takes the box's place and shape until it
// is decoded, then develops in the same loader (`usePictureArrival`, pages/Messages.jsx) — only the picture whose waiting the reader
// watched; then the picture itself is there, as any other.
import React, { useEffect, useState } from "react";
import { PictureLoader } from "./AiImageLoader.jsx";
import { TypingStatus } from "./AiTypingIndicator.jsx";
import { waitBoxSize } from "./pictureTiming.js";
import { useGrowOnSize } from "./useGrowOnSize.js";

/**
 * The box a picture being drawn waits in, where it will land (StreamBubble: above the reply's words, as the stored reply has its
 * picture): the site picture's shape at a picture's size (ui/pictureTiming.js `waitBoxSize`), the loader of drawing `drawKey` in it, and
 * under it `status` — the drawing's stage (`{ label, icon }`, as the reply's status line). `leaving`: the drawing is over without a picture
 * — its dots fall back as the box fades out (PICTURE_BOX_LEAVE_MS, styles.css `picture-wait-leave`).
 */
export function PictureWaitBox({ drawKey, status = null, leaving = false }) {
  const [size] = useState(() => waitBoxSize(window.innerWidth));
  // (It came after the list was laid out: a list at its newest message stays there.)
  useGrowOnSize(size.width, size.height);
  const aspect = `${size.width} / ${size.height}`;
  return (
    <>
      <figure className="attachment-image picture-wait" aria-hidden="true" data-leaving={leaving ? "" : undefined} style={{ width: size.width }}>
        <div className="picture-frame" style={{ aspectRatio: aspect }}>
          <PictureLoader drawKey={drawKey} aspect={aspect} failed={leaving} />
        </div>
      </figure>
      {status && (
        <p className="picture-stage">
          <TypingStatus label={status.label} icon={status.icon} size="sm" />
        </p>
      )}
    </>
  );
}

/**
 * A picture's arrival (`arrives`: the key of the drawing whose box the reader watched, read when it is first shown — ChatView decided
 * it; null: none): `waiting` — it holds the box's place and shape (`size`), the drawing's loader over it (`key`), until `img` is decoded;
 * then `onDecoded(img)` (its own box is measured) and `revealing` — the loader is handed the picture (`result`) and develops it in that
 * box; when it is done (`done()`, the loader's) the picture has settled (phase null: the loader gone, the picture as any other). A
 * picture that cannot be decoded, or that is decoded in a hidden tab, settles at once.
 */
export function usePictureArrival(arrives, img, onDecoded) {
  const [arrival, setArrival] = useState(() => (arrives ? { phase: "waiting", key: arrives, size: waitBoxSize(window.innerWidth), result: null } : null));
  const phase = arrival?.phase ?? null;
  useEffect(() => {
    if (phase !== "waiting") return undefined;
    const node = img.current;
    let live = true;
    const decoded = node && typeof node.decode === "function" ? node.decode() : Promise.resolve();
    decoded.then(
      () => {
        if (!live) return;
        if (node) onDecoded(node);
        // (Nobody watches a hidden tab: the picture is simply there.)
        if (!node || document.visibilityState === "hidden") setArrival(null);
        else setArrival((was) => ({ ...was, phase: "revealing", size: null, result: node }));
      },
      () => live && setArrival(null),
    );
    return () => {
      live = false;
    };
  }, [phase]);
  return {
    phase,
    key: arrival?.key ?? null,
    size: arrival?.size ?? null,
    result: arrival?.result ?? null,
    done: () => setArrival(null),
  };
}
