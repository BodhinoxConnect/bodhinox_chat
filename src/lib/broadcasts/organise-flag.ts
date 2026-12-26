/**
 * Switch for campaign labels, the campaign archive and the list of a campaign's orders (v3.1-c). Off unless exactly
 * "true". Also the parts the browser needs (no server imports here); the rest is lib/broadcasts/organise.
 *
 * CAMPAIGN_ORGANISE_ENABLED is read on the web service only; the worker has no part in it. There is no build variable:
 * the pages ask GET /api/broadcasts/organise and show nothing new when it answers 404.
 * Off: the four routes answer 404 and the pages query and render as before. Turned off later, archived campaigns are in
 * the normal list again and labels stay stored but are not shown.
 */
export function campaignOrganiseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_ORGANISE_ENABLED === 'true';
}

/** The statuses a campaign may be archived in. An allow-list: a status added later is refused until it is listed here. */
export const ARCHIVABLE_STATUSES = ['draft', 'sent', 'failed', 'cancelled'] as const;

export const LABEL_LIMITS = { perCampaign: 10, perWorkspace: 50, nameChars: 40 } as const;
