import { useCallback } from "react";
import { useStore } from "../data/store.jsx";

/**
 * The files of a drop, without folders (a dropped folder shows up as a File that cannot be read and would only
 * fail). Browsers that say what each item is (`webkitGetAsEntry`) decide by that. Where a browser cannot tell, every
 * file is kept — an empty untyped one too, which may be a real empty file (the service takes 0 bytes): a folder among
 * them then fails at reading, as its own chip (design 2026-12-01 §5; data/actions.js `runChip`).
 */
export function droppedFiles(dataTransfer) {
  const files = [...(dataTransfer?.files ?? [])];
  const items = [...(dataTransfer?.items ?? [])].filter((item) => item.kind === "file");
  if (items.length === files.length && items.every((item) => typeof item.webkitGetAsEntry === "function")) {
    return files.filter((_file, i) => !items[i].webkitGetAsEntry()?.isDirectory);
  }
  return files;
}

/**
 * `stageFiles(fileList)` for one conversation: the pickers, paste and drop all come here (design 2026-12-01 §5). Each
 * file becomes a chip above the text box, in order, and starts uploading; nothing is sent before 发送. Where sending is
 * not allowed (`block`, the hold) the hold notice is shown and nothing is staged. What the data layer says
 * (`actions.stage`): `{ok, added, ignored, text?}` or `{ok: false, error}`; null when nothing was handed over or held.
 */
export function useStageFiles(conv, block) {
  const { dispatch, actions } = useStore();
  return useCallback(
    (list) => {
      const files = [...list];
      if (files.length === 0) return null;
      if (block) {
        dispatch({ type: "toast", text: block.text });
        return null;
      }
      // (A group of Agents takes words alone, and has no buttons for files: whoever pastes or drops one is told, never left waiting for it.)
      if (conv.social?.kind === "group") {
        dispatch({ type: "toast", text: "这个群里只能发文字" });
        return null;
      }
      // (The staging's last line — files past the limit, a refused album given back — has been read once more is picked.)
      actions.clearNotice(conv.id);
      return actions.stage(conv.id, files);
    },
    [conv.id, conv.social?.kind, block, actions, dispatch],
  );
}
