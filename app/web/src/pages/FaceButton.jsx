// The face at the head of a card or a page, shown large when it is tapped: a person's or an Agent's picture, a group's own. Only a picture
// somebody chose: the letter the service draws for anyone without one opens nothing. Not in the rows of a list, where a tap opens the row.
// Shown round, as it was chosen in 调整头像: the file is a square, whose corners lie outside the circle that dialog shows as the picture.
import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { avatarSrc } from "../ui/primitives.jsx";
import { SingleImageViewer } from "../ui/ImageViewer.jsx";

/**
 * The address of the picture of `id` (a person, an Agent), or null while it has none or that is not known. The service is asked, whatever
 * the version: a new name makes a new version too, and the one held here may be old (not everyone whose card I can open is one whose
 * changes I am told of). While a new version is asked about the one before stands.
 */
function useChosenPicture(id) {
  const { state, actions } = useStore();
  const src = id ? avatarSrc(state, id) : null;
  const [chosen, setChosen] = useState(null);
  useEffect(() => {
    if (!src) {
      setChosen(null);
      return undefined;
    }
    let alive = true;
    actions.avatarChosen(src).then((yes) => alive && setChosen(yes ? { id, src } : null));
    return () => {
      alive = false;
    };
  }, [id, src, actions]);
  return chosen?.id === id ? chosen.src : null;
}

/**
 * `children`: the avatar as drawn; the button lies over it, so that nothing is drawn again when the answer comes. `id`: whose it is; or
 * `src`, a group's own picture (its members' faces put together are none: null). `name`: as the page calls them.
 */
export function FaceButton({ id = null, src = null, name, children }) {
  const chosen = useChosenPicture(id);
  const picture = id ? chosen : src;
  const [opener, setOpener] = useState(null); // the button, while the viewer is open
  const text = `${name}的头像`;
  // (Taken away meanwhile: the viewer goes with it, and does not come back by itself with the next picture.)
  useEffect(() => {
    if (!picture) setOpener(null);
  }, [picture]);
  return (
    <span className="face">
      {children}
      {picture && <button type="button" className="face-open" aria-label={`查看${text}`} onClick={(event) => setOpener(event.currentTarget)} />}
      {picture && opener && <SingleImageViewer image={{ id: `face:${picture}`, src: picture, text, who: name, round: true }} opener={opener} onClose={() => setOpener(null)} />}
    </span>
  );
}
