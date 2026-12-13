/** Only the routes that need both switches. Creation belongs to POST /api/conversations, served even when
 * the site has no Agent groups. Wiring an external Agent adds none of these routes. */
export const WHEN_GROUPS = [
  "POST /api/agent-contacts/open",
  "POST /api/agent-groups/:id/join",
  "POST /api/agent-groups/:id/members",
  "DELETE /api/agent-groups/:id/members/:agentId",
  "PATCH /api/agent-groups/:id",
  "PUT /api/agent-groups/:id/members/:agentId/pause",
];
