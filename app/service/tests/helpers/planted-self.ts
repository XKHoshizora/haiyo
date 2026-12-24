import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach } from "vitest";
import type { Db } from "../../src/db.ts";
import { admit, seal } from "../../src/words/lock.ts";

/** What every Agent of a file with `plantedSelf` says of itself: it may be found in a reply to its owner in their own chat, and nowhere else. */
export const SELF_CANARY = "SELF-CANARY 我最怕打雷";

/**
 * Every Agent made in this file has written `SELF_CANARY` about itself (自述, src/memory/self.ts) from its first moment, and every owner is
 * answered with it: so whatever a test of the file sends a model, for whatever place, can be searched for it (`noActivity` does).
 */
export function plantedSelf({ app, db }: { app: FastifyInstance; db: Db }): void {
  beforeAll(async () => {
    // (Locked, as the service would write it. No statement may hold a token's two signs: they are made here.)
    const locked = admit(seal(SELF_CANARY)).replace("\uFDD0", "[").replace("\uFDD1", "]");
    await db.query(
      `create or replace function test_plant_self() returns trigger language plpgsql as $$ begin
         insert into agent_self_lines (agent_id, text, persona_version) values (new.principal_id, translate('${locked}', '[]', chr(64976) || chr(64977)), 1);
         return null; end $$`,
    );
    await db.query("create or replace trigger test_plant_self after insert on agents for each row execute function test_plant_self()");
  });
  beforeEach(() => {
    app.deps.config.memory.learn.self = "on";
  });
  afterAll(async () => {
    await db.query("drop function if exists test_plant_self() cascade");
  });
}
