import { describe, expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });
const page = (id: string) => `/api/agents/${id}/activity`;

async function visit(opened = true) {
  const a = await signUp(app, "did_a");
  const b = await signUp(app, "did_b");
  const agent = await mustCreateAgent(app, b, { model: { source: "site", id: "fast" }, persona: "简短。" });
  const job = await seedErrand(app, { a, b, y: agent.id, state: opened ? "open" : "drafting" });
  return { ...job, a, b, agent };
}

async function consult() {
  const v = await visit();
  await db.query("update errands set consulting = 'target', opening_text = 'PRIVATE_OPENING' where id = $1", [v.errand.id]);
  await db.query(
    `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
     values ($1, $2, $3, 'line', 'asks_you', 2)`,
    [v.errand.id, v.b.id, v.y],
  );
  return v;
}

describe("what an Agent did", () => {
  it("only the owner can read the page, with a bounded page size and a checked cursor", async () => {
    const { a, b, y } = await visit(false);
    expect((await api(app, a, "GET", page(y))).status).toBe(404);
    expect((await api(app, null, "GET", page(y))).status).toBe(401);
    expect((await api(app, b, "GET", page(y) + "?limit=51")).status).toBe(400);
    expect((await api(app, b, "GET", page(y) + "?before=bad")).status).toBe(400);
    const result = await api(app, b, "GET", page(y));
    expect(result.status).toBe(200);
    expect(result.json.items.length).toBe(0);
    expect(result.json.next).toBeNull();
  });

  it("counts a visit only after the opening posts and keeps each side's report and request to its own owner", async () => {
    const { a, b, x, y, s, errand, agent } = await consult();
    const incoming = async () => (await api(app, b, "GET", page(y))).json.items[0];
    const outgoing = async () => (await api(app, a, "GET", page(x))).json.items[0];
    const first = await incoming();
    expect(first.kind).toBe("errand");
    expect(first.direction).toBe("incoming");
    expect(first.threadId === s && first.errandId === errand.id).toBe(true);
    expect(first.state).toBe("waiting");
    expect(first.askOwner).toBe("queued");
    expect(first.reported).toBe(false);
    const other = await outgoing();
    expect(other.direction).toBe("outgoing");
    expect(other.other === agent.name).toBe(true);
    expect(other.askOwner).toBeUndefined();
    expect(other.state).toBe("open");

    await db.query(
      `with r as (insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'target', 1, 'interim', 'PRIVATE_REPORT') returning id)
       insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id) select $1, $2, $3, 'report', id from r`,
      [errand.id, b.id, y],
    );
    expect((await incoming()).reported).toBe(false);
    await db.query(
      `with m as (insert into messages (conversation_id, seq, sender_id, kind, body)
        select $2, 100 + row_number() over (), $3, 'text', '{"text":"PRIVATE_QUESTION","report":true}' from errand_deliveries where errand_id = $1 returning id, seq)
       update errand_deliveries set message_id = m.id from m where errand_id = $1 and m.seq = case when kind = 'line' then 101 else 102 end`,
      [errand.id, agent.conversationId, y],
    );
    await db.query("update errands set state = 'done', ended_at = now(), consulting = null where id = $1", [errand.id]);
    const last = await incoming();
    expect(last.reported).toBe(true);
    expect(last.askOwner).toBe("delivered");
    expect(last.state).toBe("over");
    expect((await outgoing()).reported).toBe(false);
    expect(JSON.stringify(last).includes("PRIVATE_")).toBe(false);
  });

  it("pages through equal times without skipping or repeating an errand", async () => {
    const { a, b, x } = await visit();
    await seedErrand(app, { a, b, x, state: "open" });
    await db.query("update errands set opened_at = now() where initiator_id = $1", [x]);
    const first = await api(app, a, "GET", page(x) + "?limit=1");
    expect(first.json.items.length).toBe(1);
    const last = await api(app, a, "GET", page(x) + "?limit=1&before=" + encodeURIComponent(first.json.next));
    expect(last.json.items.length).toBe(1);
    expect(first.json.items[0].errandId !== last.json.items[0].errandId).toBe(true);
    expect(last.json.next).toBeNull();
  });
});
