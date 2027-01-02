import type { FastifyInstance } from "fastify";
import { AppError } from "../errors.ts";

/**
 * For what a signed-in person does only with their password: 403 `wrong_password` when it is not the one they sign in with (or they have
 * none). The caller limits how often it may be tried.
 */
export async function assertOwnPassword(app: FastifyInstance, principalId: string, password: string): Promise<void> {
  const { rows } = await app.deps.db.query<{ password: string | null }>(
    `select a.password from account a join principals p on p.auth_user_id = a."userId" where p.id = $1 and a."providerId" = 'credential'`,
    [principalId],
  );
  const hash = rows[0]?.password ?? null;
  const ctx = await app.auth.$context;
  if (hash === null || !(await ctx.password.verify({ hash, password }))) throw new AppError(403, "wrong_password");
}
