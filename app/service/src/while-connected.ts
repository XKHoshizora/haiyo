import type { FastifyRequest } from "fastify";
import type { Socket } from "node:net";
import { AppError } from "./errors.ts";

/** `work` for the caller of `req`; its signal aborts once their connection is gone, for nobody is left to answer. */
export async function whileConnected<T>(req: FastifyRequest, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const gone = new AbortController();
  const leave = () => gone.abort(new AppError(400, "invalid_request"));
  // (The connection's end and not the request's: that one closes as soon as it has been read.)
  const socket = req.raw.socket as Socket | undefined;
  socket?.once("close", leave);
  // (Who left before the line above makes no other event.)
  if (socket?.destroyed) leave();
  try {
    return await work(gone.signal);
  } finally {
    socket?.off("close", leave);
  }
}
