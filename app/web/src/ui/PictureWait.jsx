// While an Agent draws a picture (pictures in chat), the place the picture will land: a box of the site picture's shape with the
// drawing's loader in it (ui/AiImageLoader.jsx: dots rising into a floating cloud), and under it the drawing's stage and how long it has
// been drawing, its letters rising in turn (ui/AiTypingIndicator.jsx `wave`; pages/AgentChatBits.jsx says which and when; the box stays
// once the picture is made). When the
// reply lands with its picture, the picture takes the box's place and shape until it is decoded, then develops in the same loader
// (`usePictureArrival`, pages/Messages.jsx) — only the picture whose waiting the reader watched; then the picture itself is there, as
// any other. When the drawing ends without one, the box stays as the failed card (the loader's failed state: its dots fallen back,
// 创作失败), and so does the stored reply that takes its place — for every reader, after a reload too (`pictureFailed`).
import React, { useEffect, useState } from "react";
import { PictureLoader } from "./AiImageLoader.jsx";
import { TypingStatus } from "./AiTypingIndicator.jsx";
import { waitBoxSize } from "./pictureTiming.js";
import { useGrowOnSize } from "./useGrowOnSize.js";

/**
 * The box of a picture being drawn, where it will land (StreamBubble: above the reply's words, as the stored reply has its picture): the
 * site picture's shape at a picture's size (`shape`: the site's picture size; ui/pictureTiming.js `waitBoxSize`), the loader of drawing `drawKey` in it, and under it
 * `status` — the drawing's stage and the time it has drawn (`{ label, after }`: the words, then 12 秒). `failed`: the drawing ended without a picture — the
 * failed card, in the same box (also a stored reply's, pages/Messages.jsx): read in place by the loader's own name (图片。创作失败), while a
 * box that waits is hidden from assistive technology (its stage line says it). `progress`: how far the vendor says the picture is, when it
 * says (the loader's pill shows only then; never told, none shows). `canRetry`, `onRetry`: the owner's 重新生成 (ui/AiImageLoader.jsx).
 */
export function PictureWaitBox({ drawKey, shape = null, status = null, progress = null, failed = false, canRetry = false, onRetry = null }) {
  const [size] = useState(() => waitBoxSize(window.innerWidth, shape));
  // (It came after the list was laid out: a list at its newest message stays there.)
  useGrowOnSize(size.width, size.height);
  const aspect = `${size.width} / ${size.height}`;
  return (
    <>
      <figure className="attachment-image picture-wait" data-failed={failed ? "" : undefined} style={{ width: size.width }}>
        <div className="picture-frame" style={{ aspectRatio: aspect }}>
          <PictureLoader drawKey={drawKey} aspect={aspect} progress={progress} failed={failed} canRetry={canRetry} onRetry={onRetry} />
        </div>
      </figure>
      {status && (
        <p className="picture-stage">
          <TypingStatus label={status.label} after={status.after} size="sm" variant="wave" />
        </p>
      )}
    </>
  );
}

/**
 * A picture's arrival (`arrives`: the key of the drawing whose box the reader watched, read when it is first shown — ChatView decided
 * it; null: none): `waiting` — it holds the box's place and shape (`size`, of the site's picture size `shape`), the drawing's loader over it (`key`), until `img` is decoded;
 * then `onDecoded(img)` (its own box is measured) and `revealing` — the loader is handed the picture (`result`) and develops it in that
 * box; when it is done (`done()`, the loader's) the picture has settled (phase null: the loader gone, the picture as any other). A
 * picture that cannot be decoded, or that is decoded in a hidden tab, settles at once.
 */
export function usePictureArrival(arrives, img, onDecoded, shape = null) {
  const [arrival, setArrival] = useState(() => (arrives ? { phase: "waiting", key: arrives, size: waitBoxSize(window.innerWidth, shape), result: null } : null));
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
