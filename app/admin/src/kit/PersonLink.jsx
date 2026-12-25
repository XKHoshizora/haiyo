import { Typography } from "antd";
import { navigate } from "./router.js";

/** `id`'s page in 找人, opened in place on a plain click (another tab or window as the browser does with any link). */
export function PersonLink({ id, children }) {
  const href = `/people/${encodeURIComponent(id)}`;
  const onClick = (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
  // The size of the line it is in (主人：… is a secondary line).
  return <Typography.Link href={href} onClick={onClick} style={{ fontSize: "inherit" }}>{children}</Typography.Link>;
}
