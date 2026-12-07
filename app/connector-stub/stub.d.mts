// Types of stub.mjs for app/service/tests/external-e11.test.ts (the stub itself is plain Node).
import type { KeyObject } from "node:crypto";

export declare const SUBPROTOCOL: string;
export declare const CLIENT_TIMES: {
  heartbeatMs: number;
  localCancelMs: number;
  watchdogMs: number;
  reconnectFirstMs: number;
  reconnectMaxMs: number;
  reconnectJitter: number;
};
export declare function authMessage(nonce: string, connectionId: string, generation: number): Buffer;

export interface StubClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}
export declare const realClock: StubClock;

export type StubFrame = { type: string; [field: string]: any };
export type StubEvent = { type: string; [field: string]: unknown };

export declare class StubVendor {
  starts: Map<string, number>;
  kills: Map<string, number>;
  ms: number;
  running(runId: string): boolean;
}

export interface StubKey {
  connectionId: string;
  generation: number;
  privateKey: KeyObject | string;
}

export declare class StubClient {
  constructor(o: {
    url: string;
    key: StubKey;
    version?: string;
    capabilities?: Record<string, unknown>;
    clock?: StubClock;
    vendorMs?: number;
    onEvent?: (e: StubEvent) => void;
    times?: typeof CLIENT_TIMES;
  });
  url: string;
  vendor: StubVendor;
  frames: StubFrame[];
  closes: Array<{ code: number; clean: boolean }>;
  socketSeq: number | null;
  ready: boolean;
  stopped: boolean;
  lastAck: number | null;
  running: Map<string, { runId: string; attempt: number }>;
  pending: Map<string, { runId: string; attempt: number }>;
  faults: { neverAccept: boolean; loseAccept: number; loseAccepted: number; reconnect: boolean; noHeartbeat: boolean };
  until(pred: () => boolean, ms?: number, what?: string): Promise<void>;
  frame(type: string, n?: number): StubFrame | undefined;
  count(type: string): number;
  start(): Promise<void>;
  stop(): void;
  connect(): Promise<void>;
  sendRaw(frame: Record<string, unknown>): boolean;
  heartbeat(): void;
  accept(offer: StubFrame): void;
  freeze(ms: number): void;
  halfOpen(): void;
  stopReading(): void;
  drop(): void;
  reconnectNow(): Promise<void>;
}
