/**
 * Switch for the campaign list tools (ie-b): check numbers, paste numbers, link tags. Off unless exactly "true".
 *
 * CAMPAIGN_LIST_TOOLS_ENABLED is read on the web service only (campaign creation, the paste route and /r/<token> run
 * there); set it on the worker too so the two do not drift. There is no build variable: the wizard asks
 * GET /api/broadcasts/list-tools and shows nothing new when it answers 404.
 * Off: both new routes answer 404, a create request with link tags is refused, drafts drop them, and a click opens the
 * stored destination unchanged, also for campaigns created with tags while it was on.
 */
export function campaignListToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_LIST_TOOLS_ENABLED === 'true';
}
