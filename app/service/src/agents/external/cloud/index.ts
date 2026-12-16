import type { FastifyInstance } from "fastify";
import type { HubControl } from "../contracts.ts";
import { registerCloudMcp } from "./mcp.ts";
import { registerCloudOauth, type CloudDeps } from "./oauth.ts";

/**
 * Assistants in a vendor's cloud, connected by URL: the sign-in (oauth.ts) and the endpoint (mcp.ts). app.ts calls this only while
 * external Agents are on AND `EXTERNAL.cloud` names a product; otherwise none of these addresses exists. In a scope of its own, because
 * OAuth's token request is a form (RFC 6749 §4.1.3) and no other route of the site may start to read one.
 */
export async function registerCloud(app: FastifyInstance, hub: HubControl | null): Promise<void> {
  const { config } = app.deps;
  const deps: CloudDeps = { hub, open: () => (config.externalSwitch.enabled ? (config.externalSwitch.cloud ?? []) : []) };
  await app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, new URLSearchParams(body as string)));
    registerCloudOauth(scope, deps);
    registerCloudMcp(scope, deps);
  });
}
