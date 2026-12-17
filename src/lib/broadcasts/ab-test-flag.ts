/**
 * Switch for A/B tests of campaign messages (v1.4-l). Off unless exactly "true".
 *
 * CAMPAIGN_AB_TEST_ENABLED (web and worker): a campaign can be created with a second message version, and the results
 * route answers. NEXT_PUBLIC_CAMPAIGN_AB_TEST_ENABLED (build): the wizard and the campaign page show it.
 * With both unset a create request with a version B is refused and nothing else changes. Turned off later, A/B
 * campaigns already created still send every person their own version: the sender never reads the switch.
 */
export function campaignAbTestEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_AB_TEST_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function campaignAbTestPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_CAMPAIGN_AB_TEST_ENABLED === 'true';
}

/** Below this many recipients per version, the results carry a "too few" note. */
export const AB_MIN_RECIPIENTS = 100;
