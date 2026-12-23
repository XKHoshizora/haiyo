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
