// The connector's socket as connector-tap.mjs serves it to app/connector/src/protocol/client.ts: the real `openSocket`, each text frame
// in and out recorded by its allowlisted fields (connector-tap.mjs `frameRecord`) before it goes on unchanged.
import { openSocket as realOpen } from "../../../app/connector/src/protocol/ws.ts";
import { noteFrame } from "./connector-tap.mjs";

/** That the connector's client was handed this wrapper (the tap's own check; connector-tap.mjs `tapped`). */
globalThis.__hyTapSocket = true;

const note = (dir, text) => {
  try {
    noteFrame(dir, text);
  } catch {
    /* the recorder never stands in the connector's way */
  }
};

export const openSocket = async (url, protocol) => {
  const s = await realOpen(url, protocol);
  const send = s.send.bind(s);
  s.send = (text) => {
    const sent = send(text);
    if (sent) note("out", text);
    return sent;
  };
  const onMessage = s.onMessage.bind(s);
  let first = true;
  s.onMessage = (fn) => {
    // Recorded once per frame however many listeners the client adds.
    const recorder = first;
    first = false;
    onMessage((text) => {
      if (recorder) note("in", text);
      fn(text);
    });
  };
  return s;
};
