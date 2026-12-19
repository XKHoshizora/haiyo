import { z } from "zod";
import { changeOperator, createOperator, voidCredentials } from "../operators.ts";
import type { Command } from "../registry.ts";

const manage = { permission: "operators.manage", reasons: ["other"] } as const;
const target = (operatorId: string) => `operator:${operatorId}`;
const existing = {
  ...manage,
  input: z.strictObject({ operatorId: z.uuid().toLowerCase() }),
  target: ({ operatorId }: { operatorId: string }) => target(operatorId),
};
const pending = (operatorId: string) => ({ targetIds: [target(operatorId)], fields: {}, result: { operatorId, state: "pending" } });

export const operatorAdd: Command<{ email: string; name: string }> = {
  ...manage,
  name: "operator.add",
  danger: "normal",
  input: z.strictObject({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    name: z.string().trim().min(1).max(64).refine(s => !s.includes("\0") && !/\p{Cs}/u.test(s)),
  }),
  target: () => null,
  audit: {},
  async run(t, ctx, input) {
    return pending(await createOperator(t, ctx.op!, input));
  },
};

export const operatorReset: Command<{ operatorId: string; pending?: boolean }> = {
  ...existing,
  // `pending`: the page saw an operator who had not set a password yet and asks only for a new link (重新发送设置邮件).
  input: z.strictObject({ operatorId: z.uuid().toLowerCase(), pending: z.literal(true).optional() }),
  name: "operator.reset",
  danger: "stops-someone",
  audit: {},
  async run(t, ctx, { operatorId, pending: expectPending }) {
    await voidCredentials(t, ctx.op!, operatorId, ctx.operatorId, expectPending === true);
    return pending(operatorId);
  },
};

function availability(disabled: boolean): Command<{ operatorId: string }> {
  return {
    ...existing,
    name: disabled ? "operator.disable" : "operator.restore",
    danger: disabled ? "stops-someone" : "normal",
    audit: { unchanged: "bool" },
    async run(t, ctx, { operatorId }) {
      const unchanged = !(await changeOperator(t, operatorId, { disabled }, ctx.operatorId));
      return { targetIds: [target(operatorId)], fields: { unchanged }, result: { operatorId, disabled, unchanged } };
    },
  };
}

export const operatorDisable = availability(true);
export const operatorRestore = availability(false);
