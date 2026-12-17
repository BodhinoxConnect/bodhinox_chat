/**
 * Switch for the campaign failure tag and the combined campaign report (v1.3-p). Off unless exactly "true".
 *
 * CAMPAIGN_FAILURE_TAG_ENABLED (web and worker): a campaign can carry a tag for contacts whose message fails
 * (lib/broadcasts/failed-tags), and the combined report routes answer.
 * NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED (build): the wizard, the campaign page and the list offer them.
 * With both unset nothing is tagged or untagged and both report routes answer 404, as before. Turned off later,
 * tags already added stay (no automatic removal) and jobs already queued still finish.
 */
export function campaignFailureTagEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_FAILURE_TAG_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function campaignFailureTagPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED === 'true';
}
