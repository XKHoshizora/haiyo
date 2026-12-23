import { z } from "zod";

/** The keys of a zod object schema, looking through optional/nullable/default/pipe wrappers. */
export function shapeKeys(schema: unknown): string[] {
  let s = schema as { _zod?: { def: Record<string, any> } } | undefined;
  for (let depth = 0; depth < 10 && s?._zod; depth++) {
    const def = s._zod.def;
    if (def.type === "object") return Object.keys(def.shape);
    if (["optional", "nullable", "default", "catch", "readonly", "nonoptional"].includes(def.type)) s = def.innerType;
    else if (def.type === "pipe") s = def.in;
    else return [];
  }
  return [];
}

/**
 * Whether a request of this zod schema can name something by its id, wherever in it: a key called so, or a value that has an id's form — in a
 * list, as a record's key, in one of several shapes. A message signed by a key counts: what it names is inside it.
 */
export function takesAnId(schema: unknown): boolean {
  if (!(schema instanceof z.ZodType)) return false;
  return /"(id|ids|\w+Ids?|sig)":|"format":"uuid"/.test(JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })));
}
