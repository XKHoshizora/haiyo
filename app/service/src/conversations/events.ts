import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { CONTEXT_ONLY_KEYS, type StoredMessage } from "../messages/model.ts";

export type MessagesListener = (messages: StoredMessage[]) => void | Promise<void>;
export type MembershipListener = (conversationId: string, principalIds: string[], seatChanged: string[]) => void | Promise<void>;

/** What a committed write announces. */
export interface Change {
  /** A retained answer has a different display name after account erasure. */
  polls?: Array<{ room: string; id: string }>;
  /** Every stored message, system notices included. */
  messages: StoredMessage[];
  /**
   * Conversations whose members, title, creator, open state or sendability changed, each with everyone
   * affected: members before and after the change (so someone who just left is included).
   * `seatChanged`: only the people who left or changed seats (whose app-icon number may have changed);
   * absent when nobody's seat ended or changed (joins, renames, avatar swaps, sendability flips).
   */
  conversations: Array<{ conversationId: string; principalIds: string[]; seatChanged?: string[] }>;
}

/** Per-app registry of conversation listeners (on `Deps`), in the style of `SocialEvents`. */
export interface ConversationEvents {
  onPollChanged(fn: (room: string, id: string) => void): () => void;
  onMessages(fn: MessagesListener): () => void;
  onMembershipChanged(fn: MembershipListener): () => void;
  /** Call only after the transaction has committed. Never throws; listener failures are logged. */
  publish(change: Change, log: Pick<FastifyBaseLogger, "error">): void;
}

function listeners<A extends unknown[]>(label: string) {
  const fns = new Set<(...args: A) => void | Promise<void>>();
  return {
    on(fn: (...args: A) => void | Promise<void>): () => void {
      fns.add(fn);
      return () => void fns.delete(fn);
    },
    emit(log: Pick<FastifyBaseLogger, "error">, args: () => A): void {
      for (const fn of [...fns]) {
        try {
          Promise.resolve(fn(...args())).catch((err) => log.error({ err }, `${label} listener failed`));
        } catch (err) {
          log.error({ err }, `${label} listener failed`);
        }
      }
    },
  };
}

export function createConversationEvents(): ConversationEvents {
  const polls = listeners<[string, string]>("poll");
  const messages = listeners<[StoredMessage[]]>("messages");
  const membership = listeners<[string, string[], string[]]>("membership");
  return {
    onPollChanged: polls.on,
    onMessages: messages.on,
    onMembershipChanged: membership.on,
    publish(change, log) {
      // Each listener gets its own arrays, so one cannot disturb what the next one sees.
      if (change.messages.length > 0) {
        // The notifier and the hub see this event before either chooses the fields to send. Even the owner's
        // other devices have no use for the private history of a tool call. Leave the writer's body alone: a
        // later reply in this conversation reads the original from the database, never from a listener.
        const published = change.messages.map((message) => {
          if (!CONTEXT_ONLY_KEYS.some((key) => Object.hasOwn(message.body, key))) return message;
          const body = { ...message.body };
          for (const key of CONTEXT_ONLY_KEYS) delete body[key];
          return { ...message, body };
        });
        messages.emit(log, () => [[...published]]);
      }
      for (const p of change.polls ?? []) polls.emit(log, () => [p.room, p.id]);
      for (const c of change.conversations) membership.emit(log, () => [c.conversationId, [...c.principalIds], [...(c.seatChanged ?? [])]]);
    },
  };
}

/** Subscribe to every stored message (after commit). Returns unsubscribe. */
export function onMessages(app: FastifyInstance, fn: MessagesListener): () => void {
  return app.deps.conversations.onMessages(fn);
}

/** Subscribe to joins, leaves, removals, creator changes, renames, closing and direct-chat sendability flips. */
export function onMembershipChanged(app: FastifyInstance, fn: MembershipListener): () => void {
  return app.deps.conversations.onMembershipChanged(fn);
}
