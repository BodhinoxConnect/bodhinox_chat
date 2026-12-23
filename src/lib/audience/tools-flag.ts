/**
 * Switch for the audience tools (v3.1-b): import into a list, freeze a segment as a list, and the retargeting
 * conditions "tapped a campaign button" and "answered a form question". Off unless exactly "true".
 *
 * AUDIENCE_TOOLS_ENABLED is read on the web service and on the worker (flow segment conditions and scheduled
 * campaigns compile filters there): turn the worker on first. There is no build variable: the browser learns it from
 * `audience_tools: true` in the GET answers of /api/lists, /api/segments and /api/segments/overview.
 * Off: POST /api/segments/[id]/freeze and GET /api/audience/retarget-options answer 404, an import with a listId is
 * refused, and the two conditions still parse (a saved segment loads) but are refused when used and match nobody, so
 * an audience never widens. A freeze already queued still finishes.
 */
export function audienceToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AUDIENCE_TOOLS_ENABLED === 'true';
}
