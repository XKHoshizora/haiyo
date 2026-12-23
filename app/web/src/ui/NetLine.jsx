import React from "react";
import { useStore } from "../data/store.jsx";

/**
 * That the network is gone, as one thin line under the header of what is on screen (a list, or on a phone the chat): the data layer says when
 * (data/store.jsx `connectionLost`). Never beside each message. Before the first sync the lists say it themselves, with a retry (`LoadingRow`).
 */
export function NetLine() {
  const { state } = useStore();
  if (!state.loaded || !state.connectionLost) return null;
  return (
    <p className="net-line" role="status">
      网络断开，正在重连
    </p>
  );
}
