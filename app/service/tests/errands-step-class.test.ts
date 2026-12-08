import { describe, expect, test } from "vitest";
import { lockAccount } from "../src/accounts/store.ts";
import { AppError } from "../src/errors.ts";
import { stepCovered } from "../src/errands/limits.ts";
import { admit } from "../src/metering/admit.ts";
import type { Resolved } from "../src/models/resolve.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands I3 steps 5–6 review, #5 (hardening.md): `stepCovered` — X's step admitted only while A's pots cover it and one final page — and
 * admission itself must agree on money. With a site model priced at zero and nothing left of what its class may use, the step and the
 * page cost nothing, so `stepCovered` said `ok`; admission then refused the call `no_quota` (its class rule: nothing left of the class),
 * the step ended as an ordinary failure (`unavailable_self`), and X's final added `points_self` and `no_summary` — two endings for A.
 * The invariant: whatever admission would refuse for money, `stepCovered` refuses first (`points_self`: the one points stop). Synthetic.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false });
const LIFTED = { steps: true, extensions: true } as const;

const ZERO = { inputMicroPerToken: 0, outputMicroPerToken: 0 };
const model = (tier: "free" | "paid") =>
  ({ source: "site", name: "fast", tier, price: ZERO, contextTokens: 100_000, call: { protocol: "openai_chat", maxOutputTokens: 1000 } }) as unknown as Resolved;
const setBalance = async (ownerId: string, micro: bigint) => {
  await db.tx((t) => lockAccount(t, ownerId));
  await db.query("update accounts set balance_micro = $2 where principal_id = $1", [ownerId, micro.toString()]);
};
const covered = (ownerId: string, free: bigint, tier: "free" | "paid") =>
  db.tx((t) =>
    stepCovered(t, { ...app.deps.config, freeDailyMicro: free }, { ownerId, runId: null, resolved: model(tier), stepHoldMicro: 0n, stepHeldTokens: 5_000, now: new Date(), built: LIFTED }),
  );
const admitted = async (ownerId: string, free: bigint, tier: "free" | "paid"): Promise<"ok" | "no_quota"> => {
  try {
    await db.tx((t) => admit(t, { ...app.deps.config, freeDailyMicro: free }, ownerId, model(tier), 5_000, new Date()));
    return "ok";
  } catch (err) {
    if (err instanceof AppError && err.code === "no_quota") return "no_quota";
    throw err;
  }
};

let n = 0;
describe("X's step: stepCovered refuses whatever admission refuses for money", () => {
  test("a zero-priced model with nothing left of its class: points_self — the call admission would refuse no_quota", async () => {
    const a = await signUp(app, `scz${++n}x${Math.floor(Math.random() * 1e6)}`);
    await setBalance(a.id, 0n);
    for (const tier of ["free", "paid"] as const) {
      expect(await admitted(a.id, 0n, tier)).toBe("no_quota");
      expect(await covered(a.id, 0n, tier)).toBe("points_self");
    }
  });

  test("a zero-priced model with something left of its class: ok, as admission admits it", async () => {
    const a = await signUp(app, `scz${++n}x${Math.floor(Math.random() * 1e6)}`);
    await setBalance(a.id, 0n);
    expect(await admitted(a.id, 1n, "free")).toBe("ok");
    expect(await covered(a.id, 1n, "free")).toBe("ok");
    // A paid-tier model: the allowance pays nothing of it.
    expect(await admitted(a.id, 1n, "paid")).toBe("no_quota");
    expect(await covered(a.id, 1n, "paid")).toBe("points_self");
    await setBalance(a.id, 1n);
    expect(await admitted(a.id, 0n, "paid")).toBe("ok");
    expect(await covered(a.id, 0n, "paid")).toBe("ok");
  });
});
