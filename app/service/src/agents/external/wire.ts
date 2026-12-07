import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { Db } from "../../db.ts";
import { setExternalWire, type ExternalWire } from "../../messages/principals.ts";
import type { DbAgentPort } from "../port-impl.ts";
import type { WithExternal } from "./authority.ts";
import { setHubControl } from "./contracts.ts";
import { ExternalHub } from "./hub.ts";
import { standingSql } from "./kind.ts";
import { createWaitingSeam, type WaitingPush, type WaitingSeam } from "./waiting.ts";

/**
 * External Agents: THE WIRING (docs/design/2026-12-08-external-agents-wiring.md §2, task X2). Everything external in a process hangs
 * off one decision, taken once at build (`externalWanted`):
 *
 *  - WANTED — the switch is on (`EXTERNAL {"enabled": true}`), or something external is live (`externalRowsExist`): the seam is installed
 *    (`config.external`: every statement reads an Agent's standing), the hub is built and started (offers, the sweep, the stored
 *    outcomes), the wire is set (`setExternalWire`: the mark, the company line, online), and app.ts registers the connector's socket,
 *    the pairing routes and the run tools' endpoint.
 *  - NOT WANTED — the switch is off and nothing external is live: none of it. `buildExternal` returns null, no statement reads an
 *    external table, none of these routes exists (the owner's 留言 routes, routes.ts, are served either way: an in-site Agent has
 *    none), and the site is the site without this feature.
 *
 * "Off" with rows refuses only new pairings, new external Agents and connector sockets (pairing.ts `switchOn`; socket.ts `accepts`):
 * what exists keeps its mark and its 留言, and its queued runs end by their stored outcomes (the sweep), never silently.
 *
 * TWO STEPS, because the seam must be on the configuration before the port is made and the hub needs the port: `buildExternal` makes
 * the seam (its pushes are bound later: `bind`), then `bind` makes the hub and sets the wire. `stop` is the reverse, for the app's
 * close: the hub's timer and sockets, what it had under way (`idle`), then the wire.
 */

/**
 * Whether anything external is LIVE: an external Agent not deleted, or a connection not revoked (one statement; false on a schema
 * without the tables: before migration 103). Deleted Agents and revoked connections do not count — nothing of theirs can run, be
 * called or be offered any more — so a site whose last external Agent was deleted, with the switch off, is the site without the feature.
 */
export async function externalRowsExist(db: Db): Promise<boolean> {
  try {
    const { rows } = await db.query<{ any: boolean }>(
      `select (exists (select 1 from agents a where a.producer = 'external' and a.deleted_at is null)
            or exists (select 1 from external_connections xc where xc.revoked_at is null)) as any`,
    );
    return rows[0]?.any === true;
  } catch (err) {
    // undefined_table / undefined_column: a schema from before the external migrations (a test of an older migration starts current code on it).
    const code = (err as { code?: string }).code;
    if (code === "42P01" || code === "42703") return false;
    throw err;
  }
}

/** THE decision (see the head): the switch, or a row. A configuration that already carries a seam (a test's own) is left as it is. */
export async function externalWanted(db: Db, config: Config & WithExternal): Promise<boolean> {
  if (config.external !== undefined) return false;
  return config.externalSwitch.enabled || (await externalRowsExist(db));
}

type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error">;

export interface ExternalBuilt {
  /** `config.external`, from the first statement on. */
  readonly seam: WaitingSeam;
  /** The hub, once bound (null before). */
  hub(): ExternalHub | null;
  /** Step two: the hub around the port made with the seam's configuration, the seam's pushes, and the wire. */
  bind(o: { config: Config & WithExternal; port: DbAgentPort; log: Log; push: WaitingPush }): ExternalHub;
  /** The app is closing: no more offers, sockets closed (1001), what was under way waited for, the wire unset. Before the database closes. */
  stop(): Promise<void>;
}

/** Step one (before the port exists): the seam, its pushes and log bound at `bind` (nothing can leave a 留言 before the app listens). */
export function buildExternal(deps: { db: Db }): ExternalBuilt {
  let push: WaitingPush | null = null;
  let log: Log | null = null;
  let hub: ExternalHub | null = null;
  let wire: ExternalWire | null = null;
  const seam = createWaitingSeam(standingSql, {
    db: deps.db,
    push: { waitingLeft: (notice) => push?.waitingLeft(notice), receipt: (target) => push?.receipt?.(target) },
    log: { warn: (...args: unknown[]) => (log?.warn as ((...a: unknown[]) => void) | undefined)?.(...args) } as Pick<FastifyBaseLogger, "warn">,
  });
  return {
    seam,
    hub: () => hub,
    bind(o) {
      if (hub !== null) throw new Error("external: bound twice");
      push = o.push;
      log = o.log;
      hub = new ExternalHub({ db: deps.db, config: o.config, port: o.port, log: o.log });
      const bound = hub;
      wire = { online: (id) => bound.online(id) };
      setExternalWire(wire);
      setHubControl(bound);
      return hub;
    },
    async stop() {
      hub?.stop();
      await hub?.idle();
      // Only its own: another app built later in the same process (tests) keeps the wire it set.
      if (wire !== null) setExternalWire(null, wire);
      if (hub !== null) setHubControl(null, hub);
      wire = null;
    },
  };
}
