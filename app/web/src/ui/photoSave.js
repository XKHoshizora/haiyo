// A tap in the viewer and the same tap in a message's menu (docs/design/2026-12-13-photo-save-bridge.md). A menu can close and
// a viewer step away while the system is asking for permission. What is busy belongs to the picture, by its URL, not the button
// that may already be gone. The original and the picture shown in the conversation have different URLs.
import { useSyncExternalStore } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { hello, inShell, pictureAddress, savePhoto, shellOffers, watchHello } from "../shell/bridge.js";

let pending = new Set();
const watchers = new Set();
function mark(url, busy) {
  pending = new Set(pending);
  if (busy) pending.add(url);
  else pending.delete(url);
  for (const fn of watchers) fn();
}

function subscribe(fn) {
  if (!inShell()) return () => {};
  watchers.add(fn);
  // The first answer may still be on its way (the page has already asked). watchHello tells of later ones, including a late reply.
  hello().then(fn);
  const off = watchHello(fn);
  return () => {
    watchers.delete(fn);
    off();
  };
}

/** The URLs on their way to Photos, or null where a tap must still be the browser's own download. */
const current = () => (shellOffers("photo.save") ? pending : null);
export const usePhotoSaves = () => useSyncExternalStore(subscribe, current, () => null);

/**
 * On messages sent before the type was kept, attachmentView says null. Ask just for the headers in that one case: a file
 * can have the wrong extension or none at all. The service's HEAD checks the same right to the file without even opening
 * the blob (attachments/routes.ts). Give that small lookup the old thirty seconds. Only the shell ever downloads the file.
 */
async function earlierType(url) {
  const address = pictureAddress(url);
  if (!address || !shellOffers("photo.save")) return null;
  const head = await fetch(address, { method: "HEAD", mode: "same-origin", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(30_000) });
  return head.ok ? head.headers.get("content-type") : null;
}

/**
 * The service already says what kind of picture it kept. Send that with the very address and name the download link would
 * have used. Only the shell knows whether Photos took it: even after a timeout the write might finish, so never follow a
 * failed attempt with a download (on the phone that would open the share sheet).
 */
export async function savePicture(url, name, type, dispatch) {
  if (pending.has(url)) return;
  mark(url, true);
  let text = "没能保存，再试一次";
  try {
    const result = await savePhoto({ url, name, type: type === null ? await earlierType(url) : type });
    if (result.saved) text = "已保存到相册";
    if (result.denied) text = `没有相册权限，请在系统设置里允许 ${PRODUCT_NAME} 添加照片`;
  } catch {
    // (The headers of an older picture could not be had: the same short word as a failed save.)
  } finally {
    mark(url, false);
  }
  dispatch({ type: "toast", text });
}
