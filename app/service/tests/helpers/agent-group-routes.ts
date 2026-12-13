/** Agent groups are served only when both the site and the group switch are on. Kept apart from the external routes: an external
 * Agent cannot be put in one, and wiring an external Agent adds none of these routes. */
export const WHEN_GROUPS = [
  "POST /api/agent-contacts/open",
  "POST /api/agent-groups",
  "POST /api/agent-groups/:id/members",
  "DELETE /api/agent-groups/:id/members/:agentId",
  "PATCH /api/agent-groups/:id",
  "PUT /api/agent-groups/:id/members/:agentId/pause",
];
