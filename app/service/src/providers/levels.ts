import { z } from "zod";
import type { ReasoningLevel } from "../config.ts";

/**
 * The thinking levels a provider's model may list (providers/store.ts, which re-exports these, and hints.ts). Their own module
 * so that hints.ts need not import store.ts, which imports interfaces.ts, which imports hints.ts.
 */

/** A provider or its owner can explicitly list the ability to switch thinking off. An absent list is still automatic. */
export const MODEL_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningLevel[];
export type ModelLevel = (typeof MODEL_LEVELS)[number];
/** A model's supported levels: one or more distinct ones, in `MODEL_LEVELS` order. */
export const modelLevels = z
  .array(z.enum(MODEL_LEVELS))
  .min(1)
  .max(MODEL_LEVELS.length)
  .refine((list) => list.every((level, i) => i === 0 || MODEL_LEVELS.indexOf(level) > MODEL_LEVELS.indexOf(list[i - 1]!)), "distinct levels, in order");
