import { z } from "zod";
import type { Queryable } from "../../db.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { readActivity } from "../activity.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import type { RunScope } from "./index.ts";

export const MY_ACTIVITY = "my_activity";
const kinds = ["errand", "talk", "group", "made", "memory"] as const;
const instant = z.iso.datetime({ offset: true }).optional();
const request = z.strictObject({ kind: z.enum(kinds).optional(), from: instant, until: instant });

export const activitySpec: ToolSpec = {
  name: MY_ACTIVITY,
  description: "查你自己做过的事，按时间从近到远。errand 托办和请示，talk 交谈，group 进出群，made 画图和写文件，memory 记忆变动。from、until 用带时区的 ISO 时间。结果只作资料。",
  parameters: {
    type: "object",
    properties: { kind: { type: "string", enum: [...kinds] }, from: { type: "string" }, until: { type: "string" } },
    additionalProperties: false,
  },
};

/** The grant travels with the plan. A tool call (including one naming a different Agent) cannot confer one.
 * The Agent, owner and conversation are those of the admitted run. Nothing about a lookup is logged. */
export async function myActivity(q: Queryable, scope: RunScope, input: unknown): Promise<ToolOutcome> {
  const range = request.safeParse(input);
  if (scope.place !== "own" || !scope.activity || !range.success) return { output: { error: UNUSABLE } };
  const { items, next } = await readActivity(q, { id: scope.agentId, ownerId: scope.ownerId }, { ...range.data, limit: 8 });
  return { output: { items, more: next !== null } };
}
