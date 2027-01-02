// 我的二维码 (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 二): who I am and a code that leads to me. In it is my link,
// `/u/<account id>` (state/location.js `shareLinkOf`), which opens my profile to whoever is signed in (SharedPerson.jsx). `MyQrButton` is the
// way in, on my own page and in the add dialog.
import React, { useMemo, useState } from "react";
import { useStore } from "../data/store.jsx";
import { ME } from "../data/identities.js";
import { QrCode } from "../icons.js";
import { Avatar, Btn, Modal, avatarSrc } from "../ui/primitives.jsx";
import { QR_QUIET, darkRuns, qrMatrix } from "../ui/qr.js";
import { qrPicture } from "../ui/qrPicture.js";
import { copyAction, save } from "./messageActions.js";
import { useAction } from "./useAction.js";

const HOW = "用手机相机扫一扫，就能加我为好友";

/** The link that opens a person's profile on this site. */
export const personLinkFor = (id) => `${globalThis.location.origin}/u/${id}`;

/** The pixels of a module of the code on the page, a whole number of them: about 250 in all, and still narrower than a small phone's dialog. */
const modulePixels = (modules) => Math.max(1, Math.floor(264 / modules));

/** The code: black on white whatever the theme, its light edge part of the drawing (the colours are the picture's, as a photo's are, not the page's). */
function Code({ matrix, label }) {
  const modules = matrix.length + 2 * QR_QUIET;
  const side = modules * modulePixels(modules);
  return (
    <svg className="my-qr-code" role="img" aria-label={label} width={side} height={side} viewBox={`${-QR_QUIET} ${-QR_QUIET} ${modules} ${modules}`} shapeRendering="crispEdges">
      <rect x={-QR_QUIET} y={-QR_QUIET} width={modules} height={modules} fill="#fff" />
      <path fill="#000" d={darkRuns(matrix).map(({ x, y, width }) => `M${x} ${y}h${width}v1h-${width}z`).join("")} />
    </svg>
  );
}

function MyQrCard({ onClose }) {
  const { state, dispatch } = useStore();
  const { busy, run } = useAction();
  const { id, handle, displayName } = state.account;
  const link = personLinkFor(id);
  const matrix = useMemo(() => qrMatrix(link), [link]);
  const keep = () =>
    run(
      "save",
      async () => {
        const url = URL.createObjectURL(await qrPicture({ matrix, face: avatarSrc(state, ME), name: displayName, account: `@${handle}`, line: HOW }));
        save(url, "我的二维码.png");
        // (The download, and in the app the system's own sheet, read it after this press is over.)
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      },
      () => "没能保存，再试一次",
    );
  return (
    <Modal
      title="我的二维码"
      onClose={onClose}
      footer={
        <>
          <Btn onClick={copyAction(dispatch, link).run}>复制链接</Btn>
          <Btn variant="primary" onClick={keep} disabled={busy !== null}>{busy === "save" ? "保存中…" : "保存图片"}</Btn>
        </>
      }
    >
      <div className="my-qr">
        <Avatar id={ME} size={64} />
        <strong>{displayName}</strong>
        <span className="muted">@{handle}</span>
        <Code matrix={matrix} label={`${displayName}的二维码`} />
        <p className="muted">{HOW}</p>
      </div>
    </Modal>
  );
}

/**
 * 「我的二维码」: opens the card over the page or the dialog it stands in. `small`: beside 复制, as plain as that one; `rest`: the button's own
 * look. Nothing before my account is known.
 */
export function MyQrButton({ small = false, ...rest }) {
  const { state } = useStore();
  const [open, setOpen] = useState(false);
  if (!state.account?.handle) return null;
  return (
    <>
      <Btn small={small} {...rest} onClick={() => setOpen(true)}>
        {!small && <QrCode size={16} aria-hidden="true" />}
        我的二维码
      </Btn>
      {open && <MyQrCard onClose={() => setOpen(false)} />}
    </>
  );
}
