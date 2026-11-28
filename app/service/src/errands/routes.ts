import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../errors.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";

// Errands (托办), lane A's route plugin (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.4). Step 0 registers the four routes as
// stubs: each asks for a session first and then answers 404, whoever asks, until errands are built and while either switch
// (`ERRANDS.enabled`, `SOCIAL.enabled`) is off. A lane that builds one keeps, in the same edit, its probe row in tests/fuzz.test.ts and
// its README heading.
const empty = z.object({});
const errandParams = z.object({ id: uuidParam });
const noteParams = z.object({ id: uuidParam, kind: z.enum(["owner", "self"]), noteId: uuidParam });
const say = z.object({ say: z.boolean() });

export function registerErrandRoutes(app: FastifyInstance): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  /** A stub: the session is checked, then 404 (`notFound`), whoever asks. */
  const stub = async (req: Parameters<typeof requirePrincipal>[0]): Promise<never> => {
    await requirePrincipal(req);
    throw notFound();
  };

  api.post("/api/errands/:id/withdraw", { schema: { params: errandParams, querystring: empty, body: empty } }, stub);
  api.post("/api/errands/:id/end", { schema: { params: errandParams, querystring: empty, body: empty } }, stub);
  api.post("/api/errands/:id/notes", { schema: { params: errandParams, querystring: empty, body: say } }, stub);
  api.post("/api/errands/:id/notes/:kind/:noteId", { schema: { params: noteParams, querystring: empty, body: say } }, stub);
}
